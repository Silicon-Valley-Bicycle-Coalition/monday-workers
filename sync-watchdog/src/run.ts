import { postToSlack } from './alert';
import { cronSubjects, domainSubjects, heartbeatSubjects, queueSubjects, writeSwitchSubjects, type SubjectResult } from './checks';
import type { CloudflareApi } from './cloudflare';
import type { WatchdogConfig } from './config';
import { donationFormSubjects, type FormReader } from './forms';
import { mailchimpSubjects, type UsageSource } from './mailchimp';
import { decide, markSent, type SubjectState } from './state';

export interface RunDeps {
  cfg: WatchdogConfig;
  api: CloudflareApi;
  flags: KVNamespace;
  state: KVNamespace;
  slackWebhookUrl: string;
  // Where billing alerts (mailchimp:*) go, e.g. a channel the person paying the bill is in. Empty:
  // they go to slackWebhookUrl like everything else.
  billingWebhookUrl?: string;
  now: Date;
  environment: 'production' | 'sandbox';
  mailchimpUsage?: UsageSource;
  donationForm?: { token: string | undefined; read: FormReader | null };
}

const key = (subject: string) => `subject:${subject}`;

// Read by status-page (its src/syncs.ts redeclares this shape; keep the two in step).
export const SNAPSHOT_KEY = 'snapshot:latest';
export interface WatchdogSnapshot {
  runAt: string;
  subjects: { subject: string; status: 'ok' | 'bad' | 'check-failed'; detail?: string }[];
}

async function loadState(kv: KVNamespace, subject: string): Promise<SubjectState | null> {
  const raw = await kv.get(key(subject));
  return raw === null ? null : (JSON.parse(raw) as SubjectState);
}

// Billing alerts (mailchimp:*) @-mention the people in mailchimp.notify; a recovery doesn't.
function withMentions(cfg: WatchdogConfig, subject: string, kind: 'bad' | 'reminder' | 'recovered', text: string): string {
  const ids = subject.startsWith('mailchimp:') && kind !== 'recovered' ? (cfg.mailchimp?.notify ?? []) : [];
  return ids.length === 0 ? text : `${ids.map((id) => `<@${id}>`).join(' ')} ${text}`;
}

// The heartbeat goes out on the 16:xx UTC run every Monday: if it stops arriving, the watchdog is down.
const isHeartbeatRun = (now: Date) => now.getUTCDay() === 1 && now.getUTCHours() === 16;

export async function runWatchdog(deps: RunDeps): Promise<void> {
  const { cfg, api, flags, state, now } = deps;
  // Sandbox never posts to the staff channel; it logs what it would have said.
  const send =
    deps.environment === 'production'
      ? (text: string, subject?: string) =>
          postToSlack(subject?.startsWith('mailchimp:') && deps.billingWebhookUrl ? deps.billingWebhookUrl : deps.slackWebhookUrl, text)
      : async (text: string) => {
          console.log(`sync-watchdog (sandbox, not sent): ${text}`);
          return false;
        };

  const cronStates = new Map<string, SubjectState>();
  for (const [worker, w] of Object.entries(cfg.watched)) {
    for (const { cron } of w.crons) {
      const subject = `cron:${worker}:${cron}`;
      const s = await loadState(state, subject);
      if (s) cronStates.set(subject, s);
    }
  }

  const heartbeatStates = new Map<string, SubjectState>();
  for (const { subject } of cfg.heartbeats ?? []) {
    const s = await loadState(state, subject);
    if (s) heartbeatStates.set(subject, s);
  }

  const results: SubjectResult[] = [
    ...(await cronSubjects(cfg, api, cronStates, now)),
    ...(await writeSwitchSubjects(cfg, flags)),
    ...(await heartbeatSubjects(cfg, flags, now, heartbeatStates)),
    ...(await queueSubjects(cfg, api)),
    ...(await domainSubjects(cfg, api)),
    ...(await mailchimpSubjects(cfg.mailchimp, deps.mailchimpUsage, state, now)),
    ...(await donationFormSubjects(cfg.donationForm, deps.donationForm?.token, deps.donationForm?.read ?? null)),
  ];

  const failed = results.filter((r) => r.health === 'check-failed');
  if (failed.length > 0) {
    console.error(`sync-watchdog: ${failed.length} check(s) failed: ${failed.map((r) => `${r.subject} (${r.error})`).join('; ')}`);
  }

  for (const r of results) {
    if (r.health === 'check-failed') continue; // state left as it was
    const prev = r.subject.startsWith('cron:') ? (cronStates.get(r.subject) ?? null) : await loadState(state, r.subject);
    let { post, next } = decide(r.subject, r.health, prev, now, {
      repostOnNewDetail: r.subject.startsWith('domains:') || r.subject.startsWith('form:'),
      remindEveryDays: r.remindEveryDays,
    });
    if (post && (await send(withMentions(cfg, r.subject, post.kind, post.text), r.subject)) && post.kind !== 'recovered') next = markSent(next, now);
    await state.put(key(r.subject), JSON.stringify(next));
  }

  // Every subject's result this run, for status-page (the alert state above keeps no run time and
  // skips check-failed subjects). A failed write is logged; alerting has already happened.
  const snapshot: WatchdogSnapshot = {
    runAt: now.toISOString(),
    subjects: results.map((r) =>
      r.health === 'check-failed'
        ? { subject: r.subject, status: 'check-failed', detail: r.error ?? 'unknown error' }
        : r.health.ok
          ? { subject: r.subject, status: 'ok' }
          : { subject: r.subject, status: 'bad', detail: r.health.detail },
    ),
  };
  try {
    await state.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch (err) {
    console.error(`sync-watchdog: snapshot write failed: ${err instanceof Error ? err.name : 'unknown'}`);
  }

  if (isHeartbeatRun(now)) {
    const healthy = results.filter((r) => r.health !== 'check-failed' && r.health.ok).length;
    await send(`sync-watchdog: running, ${healthy} of ${results.length} subjects healthy`);
  }
}
