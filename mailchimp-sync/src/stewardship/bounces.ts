// Bounces and spam complaints for stewardship emails. Email Sending publishes an event for each
// (a Queues event subscription on the sending domain, production only: see the runbook) and this
// consumer turns one into a row in stewardship_bounces and a "Not delivered" entry on the
// person's People timeline. The daily run reads those rows to stop emailing a bounced address
// (run.ts, db/stewardshipBounces.ts readPauses).
//
// - The sending domain is shared with other Workers, and with the sandbox: an event whose sender
//   isn't the stewardship From address, or that matches no send in this environment's ledger, is
//   dropped.
// - Matching: by the provider's message id kept at send time; failing that, by the fingerprint of
//   the event's recipient against sends of the last RECENT_DAYS days (the id a send returns and
//   the id an event carries are documented in different forms).
// - The row is written before Monday is touched and keyed by the event's id, so a redelivery or a
//   retry writes one entry. It is written under `on` and `off` alike (it can only stop mail); the
//   timeline entry only under `on`. `hold`/`unknown` retry.
// - The event's shape is Cloudflare's documented one (Email Service > Event subscriptions). An
//   event of a handled type that can't be read is logged by its key names and acked.
// - Nothing here stores or logs an address: the recipient is only ever fingerprinted in memory,
//   and the receiving server's answer is scrubbed before it is kept.
import { retryDelaySeconds, runDisposition } from '../flags';
import { outageHintSeconds } from '../monday/outage';
import { redactEmails } from '../logSafe';
import type { BatchSkipContext } from '../writeSwitch';
import type { StewardshipConfig } from '../types';
import type { TimelineEntry } from '../journeyLog/monday';
import { findRecentSendByAddressHash, findSendByMessageId, type SendKey, type SendRow } from '../db/stewardshipSends';
import { markBounceWritten, recordBounce, type BounceKind } from '../db/stewardshipBounces';
import { addressHash } from './addressHash';
import { stewardshipCopy } from './copy';

const BOUNCED = 'cf.email.sending.message.bounced';
const COMPLAINED = 'cf.email.sending.message.complained';
// How far back a send is looked for by address when the message id matches nothing.
const RECENT_DAYS = 7;
// An event can arrive before the run has stored the send's message id: tried this many times.
const UNMATCHED_ATTEMPTS = 3;
const UNMATCHED_RETRY_SECONDS = 60;
const MAX_REASON = 400;
// create_timeline_item's limit on title and summary.
const MAX_TIMELINE_TEXT = 255;

export interface BounceDeps {
  settings: StewardshipConfig | null;
  db: D1Database;
  monday: { createTimelineItem(entry: TimelineEntry): Promise<string> };
  // STEWARDSHIP_UNSUBSCRIBE_SECRET: the fingerprint's key. '' matches by message id only.
  secret: string;
  isOutage: (err: unknown) => boolean;
  now?: () => Date;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

// "Name <a@b>" or a bare address, compared lowercased.
function addressOf(sender: unknown): string {
  const raw = text(sender) ?? '';
  const angled = /<([^<>]+)>\s*$/.exec(raw);
  return (angled === null ? raw : angled[1]!).trim().toLowerCase();
}

// The receiving server's answer with every address taken out (redactEmails leaves a member id,
// which is derived from the address, so that goes too).
function scrubReason(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const raw = text(candidate);
    if (raw === null) continue;
    return redactEmails(raw).replace(/<member [0-9a-f]+>/g, '[address]').slice(0, MAX_REASON);
  }
  return null;
}

export function bounceEntry(settings: StewardshipConfig, key: SendKey, kind: BounceKind, reason: string | null, at: string): TimelineEntry {
  const { subject, sequence } = stewardshipCopy(key.stage);
  const why = reason === null ? '' : ` (${reason})`;
  const body = kind === 'complaint'
    ? 'The person reported this email as spam. Member emails to them are stopped.'
    : kind === 'hard'
      ? `Not delivered: the email bounced${why}. Member emails to this address are paused. Check the address with the person; when Personal Email is corrected on People, emails resume.`
      : `Not delivered: the email bounced after several tries${why}. This may be temporary; later emails will still be sent.`;
  return {
    itemId: key.itemId, customActivityId: settings.timelineActivityId,
    title: `${kind === 'complaint' ? 'Reported as spam' : 'Not delivered'}: ${subject}`.slice(0, MAX_TIMELINE_TEXT),
    summary: sequence, content: `<p>${escapeHtml(body)}</p>`, timestamp: at,
  };
}

async function findSend(deps: BounceDeps, messageId: string | null, recipientHash: string | null, at: string): Promise<SendRow | null> {
  if (messageId !== null) {
    const byId = await findSendByMessageId(deps.db, messageId);
    if (byId !== null) return byId;
  }
  return recipientHash === null ? null : findRecentSendByAddressHash(deps.db, recipientHash, at, RECENT_DAYS);
}

export async function consumeEmailEvents(messages: readonly Message<unknown>[], deps: BounceDeps, gate: BatchSkipContext): Promise<void> {
  const { settings } = deps;
  const clock = deps.now ?? (() => new Date());
  const disposition = runDisposition(gate.mode);
  const line = (event: string, extra: Record<string, unknown>) => JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra });

  for (const message of messages) {
    const body = message.body;
    if (settings === null || !isRecord(body) || (body.type !== BOUNCED && body.type !== COMPLAINED)) {
      message.ack();
      continue;
    }
    const payload = isRecord(body.payload) ? body.payload : {};
    if (addressOf(payload.sender) !== settings.email.from.trim().toLowerCase()) {
      message.ack();
      continue;
    }
    const eventId = text(payload.eventId);
    const messageId = text(payload.messageId);
    const recipient = text(payload.recipient);
    if (eventId === null || (messageId === null && recipient === null)) {
      console.warn(line('stewardship-bounce-unparsed', { type: body.type, keys: Object.keys(payload).sort() }));
      message.ack();
      continue;
    }
    if (disposition === 'skip') {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }

    try {
      const stamp = isRecord(body.metadata) ? text(body.metadata.eventTimestamp) : null;
      const at = stamp !== null && !Number.isNaN(Date.parse(stamp)) ? new Date(stamp).toISOString() : clock().toISOString();
      const recipientHash = recipient === null || deps.secret === '' ? null : await addressHash(deps.secret, recipient);
      const send = await findSend(deps, messageId, recipientHash, at);
      if (send === null) {
        if (message.attempts < UNMATCHED_ATTEMPTS) {
          message.retry({ delaySeconds: UNMATCHED_RETRY_SECONDS });
        } else {
          // Another environment's send, or one from before message ids were kept.
          console.log(line('stewardship-bounce-unmatched', { eventId }));
          message.ack();
        }
        continue;
      }

      const bounce = isRecord(payload.bounce) ? payload.bounce : {};
      const delivery = isRecord(payload.delivery) ? payload.delivery : {};
      const kind: BounceKind = body.type === COMPLAINED ? 'complaint' : bounce.type === 'hard' ? 'hard' : 'soft';
      const reason = kind === 'complaint' ? null : scrubReason(bounce.reason, delivery.smtpResponse);
      const key: SendKey = { itemId: send.itemId, stage: send.stage, cycleKey: send.cycleKey };
      // A row from before fingerprints were kept: the event's recipient is the address it went to.
      const hash = send.addressHash ?? recipientHash;
      if (hash === null) {
        console.warn(line('stewardship-bounce-unparsed', { type: body.type, keys: Object.keys(payload).sort() }));
        message.ack();
        continue;
      }
      const { writtenAt } = await recordBounce(deps.db, { eventId, ...key, addressHash: hash, kind, reason, bouncedAt: at });
      if (writtenAt !== null) {
        message.ack();
        continue;
      }
      if (disposition === 'dry-run') {
        console.log(line('stewardship-bounce-would-write', { itemId: key.itemId, stage: key.stage, kind, eventId }));
        message.ack();
        continue;
      }
      await deps.monday.createTimelineItem(bounceEntry(settings, key, kind, reason, at));
      await markBounceWritten(deps.db, eventId, clock().toISOString());
      console.log(line('stewardship-bounce-recorded', { itemId: key.itemId, stage: key.stage, kind, eventId }));
      message.ack();
    } catch (err) {
      console.error(line('stewardship-bounce-failed', { eventId, error: err instanceof Error ? err.name : 'Error', outage: deps.isOutage(err) }));
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts, outageHintSeconds(err, clock())) });
    }
  }
}
