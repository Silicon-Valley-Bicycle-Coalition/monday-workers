import rawConfig from '../config/local.json';
import { validateConfig } from './config';
import { createApp } from './routes';
import { D1MagicLinkTokenStore } from './db/tokens';
import { D1SessionStore } from './db/sessions';
import { D1VerifiedEmailStore } from './db/verifiedEmails';
import { D1CodeFailureStore } from './db/codeFailures';
import { D1LoginAttemptStore } from './db/loginAttempts';
import { D1ChangeRequestStore } from './db/changeRequests';
import { D1CardTokenStore } from './db/cardTokens';
import { FakeMondayClient } from './monday/fakeClient';
import type { MemberEmailsBinding } from './emailSettings/memberEmails';
import { withTestAccounts } from './testAccounts/testAccountClient';
import { ConsoleEmailSender } from './email/devEmail';
import { processChangeQueueBatch } from './changeRequests/processBatch';
import { processLetterSendBatch } from './letters/processLetterSendBatch';
import { D1LetterSendStore } from './db/letterSends';
import { D1OrgStatementSendStore } from './db/orgStatementSends';
import type { ChangeQueueMessage, CommitteeMeeting, LetterSendQueueMessage } from './types';
import { MEMBER_PORTAL_PII_KEYS, WORKER, type BatchSkipContext } from './writeSwitch';

// Local-preview-only entrypoint — see README's "Local preview with dummy data" section.
// Mirrors src/index.ts but swaps every external dependency (Monday's API, Cloudflare Email
// Sending) for an in-memory fake, so `pnpm run dev:local` never makes a network call or needs
// any secret. D1 and the queues are still real bindings — cf dev simulates both locally without
// touching any cloud resource. Never deploy this file or cloudflare.config.ts's local mode.

interface LocalEnv {
  DB: D1Database;
  CHANGE_QUEUE: Queue<ChangeQueueMessage>;
  LETTER_SEND_QUEUE: Queue<LetterSendQueueMessage>;
}

// Always-succeed stand-in for the LOGIN_RATE_LIMITER binding (which cloudflare.config.ts's local
// mode deliberately omits) — rate limiting has nothing to prove in a single-user local preview.
const noopIpLimiter = { limit: async () => ({ success: true }) };

// Not a real secret — this Worker only ever runs on localhost with dummy data.
const LOCAL_LETTER_WEBHOOK_SECRET = 'local-preview-secret';

// No FLAGS binding here: every sink is already a fake, so the write switch is pinned `on`.
const LOCAL_GATE: BatchSkipContext = { worker: WORKER, environment: 'production', mode: 'on', logLevel: 'normal', piiKeys: MEMBER_PORTAL_PII_KEYS };

// In-memory stand-in for mailchimp-sync's MemberEmails entrypoint, so the email-settings link and
// page can be previewed offline: any token-shaped link counts as signed for the id before its dot
// (e.g. /email-settings?t=donor-id.<43 characters> won't pass the shape check; use a numeric id).
const localMemberEmailsOff = new Set<string>();
const localMemberEmails: MemberEmailsBinding = {
  verify: async (token) => token.split('.')[0] ?? null,
  state: async (itemId) => ({ off: localMemberEmailsOff.has(itemId) }),
  turnOff: async (itemId) => {
    localMemberEmailsOff.add(itemId);
    return 'saved';
  },
  turnOn: async (itemId) => {
    localMemberEmailsOff.delete(itemId);
    return 'on';
  },
};

// A made-up meeting two weeks out (RFC 2606 host, 555 number).
const localCommitteeMeeting = async (): Promise<CommitteeMeeting> => ({
  startsAt: `${new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)}T02:00:00Z`,
  link: 'https://meet.example.com/sample',
  dialIn: '408-555-0100',
  pin: '000 000#',
});

function buildApp(env: LocalEnv) {
  const config = validateConfig(rawConfig);
  return createApp({
    // Sandbox test accounts work here too, so their personas can be previewed offline.
    monday: withTestAccounts(new FakeMondayClient(), () => new Date()),
    testAccounts: true,
    tokenStore: new D1MagicLinkTokenStore(env.DB),
    sessionStore: new D1SessionStore(env.DB),
    verifiedEmailStore: new D1VerifiedEmailStore(env.DB),
    codeFailureStore: new D1CodeFailureStore(env.DB),
    attemptStore: new D1LoginAttemptStore(env.DB),
    emailSender: new ConsoleEmailSender(),
    ipLimiter: noopIpLimiter,
    config,
    now: () => new Date(),
    changeStore: new D1ChangeRequestStore(env.DB),
    changeQueue: { send: (message) => env.CHANGE_QUEUE.send(message).then(() => undefined) },
    letterSendStore: new D1LetterSendStore(env.DB),
    letterQueue: { send: (message) => env.LETTER_SEND_QUEUE.send(message).then(() => undefined) },
    letterWebhookSecret: LOCAL_LETTER_WEBHOOK_SECRET,
    cardTokenStore: new D1CardTokenStore(env.DB),
    writeGate: async () => LOCAL_GATE,
    memberEmails: localMemberEmails,
    committeeMeeting: localCommitteeMeeting,
  });
}

export default {
  fetch(request: Request, env: LocalEnv, ctx: ExecutionContext) {
    return buildApp(env).fetch(request, env, ctx);
  },

  async queue(batch: MessageBatch<ChangeQueueMessage> | MessageBatch<LetterSendQueueMessage>, env: LocalEnv): Promise<void> {
    const config = validateConfig(rawConfig);
    const monday = new FakeMondayClient();

    if (batch.queue === 'member-portal-change-requests-local') {
      await processChangeQueueBatch([...(batch as MessageBatch<ChangeQueueMessage>).messages], {
        store: new D1ChangeRequestStore(env.DB),
        monday,
        config,
      });
      return;
    }

    if (batch.queue === 'member-portal-letter-emails-local') {
      await processLetterSendBatch([...(batch as MessageBatch<LetterSendQueueMessage>).messages], {
        store: new D1LetterSendStore(env.DB),
        orgStore: new D1OrgStatementSendStore(env.DB),
        monday,
        tokenStore: new D1MagicLinkTokenStore(env.DB),
        emailSender: new ConsoleEmailSender(),
        config,
        now: () => new Date(),
      });
      return;
    }

    throw new Error(`member-portal (local) queue: unrecognized queue "${batch.queue}"`);
  },
};
