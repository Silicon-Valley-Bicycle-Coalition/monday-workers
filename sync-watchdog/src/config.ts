// What the watchdog watches, per environment (config/svbc.json, config/sandbox.json).
// config/coverage.test.ts keeps svbc.json in step with every Worker's cloudflare.config.ts.

import { cronMatcher } from './cron';

export interface CronWatch {
  cron: string;
  maxGapHours: number;
}

export interface WatchedWorker {
  script: string;
  // The write switch this Worker should be on; null for a Worker without one.
  expectedWrites: 'on' | 'off' | null;
  crons: CronWatch[];
}

export interface QueueWatch {
  name: string;
  maxBacklogAgeHours: number;
}

// Every Workers Custom Domain and route on one zone. Anything else on the zone, or a hostname
// pointing at a different Worker, is an alert: the sandbox deploy token can change routes on the
// whole zone (docs/manual/06-ci-and-deploy.md, "The sandbox deploy token").
export interface DomainWatch {
  zone: string;
  customDomains: Record<string, string>; // hostname -> Worker script
  routes: Record<string, string | null>; // route pattern -> Worker script (null: runs no Worker)
  // Declared in a cloudflare.config.ts but maybe not deployed yet: fine absent or on `script`.
  pending: Record<string, { script: string; reason: string }>;
}

// The Mailchimp plan's limits, read through mailchimp-sync's UsageReport entrypoint. Legacy Monthly
// bills on subscribed contacts and has no send limit; the current plans bill on all contacts
// (subscribed, unsubscribed, non-subscribed) and cap monthly sends. Update this when the plan changes.
export interface MailchimpWatch {
  plan: string; // for the alert text, e.g. "Legacy Monthly 29,501–31,000"
  basis: 'subscribed' | 'contacts';
  limit: number; // contacts the plan (or tier) covers
  warnPercent: number; // alert when the count reaches this share of the limit
  contactsRemindEveryDays?: number; // days between mailchimp:contacts reminders while it stays over; default 1
  jumpPerRun: number; // alert when the count rises by more than this between hourly runs
  monthlySendLimit: number | null;
  sendWarnPercent: number;
  // Slack user ids @-mentioned on these alerts (not on recoveries): billing goes to whoever pays
  // the bill. A mention only notifies someone who is in the channel the webhook posts to.
  notify: string[];
}

// The staff "Enter a gift" form (src/forms.ts). Its token is the DONATION_FORM_TOKEN secret, not
// config: the repository is public and the token is the whole link. `name` is only the subject's.
export interface DonationFormWatch {
  name: string;
}

// A Worker that records each success under a FLAGS key (an ISO timestamp), for work no cron run
// can vouch for (dtd-sync's weekly item reaching Done). Alerts when the key is older than
// maxAgeHours; `subject` is the alert's name.
export interface HeartbeatWatch {
  subject: string;
  key: string;
  maxAgeHours: number;
}

export interface WatchdogConfig {
  accountId: string;
  selfScript: string; // this Worker's own script: proves Cloudflare's run data is arriving
  watched: Record<string, WatchedWorker>; // key: Worker directory name
  notLive: Record<string, string>; // key: directory name, value: reason
  queues: QueueWatch[];
  domains?: DomainWatch;
  mailchimp?: MailchimpWatch;
  donationForm?: DonationFormWatch;
  heartbeats?: HeartbeatWatch[];
}

type Json = Record<string, unknown>;

function fail(message: string): never {
  throw new Error(`sync-watchdog config: ${message}`);
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

export function validateConfig(raw: unknown): WatchdogConfig {
  if (!isObject(raw)) fail('not an object');
  if (typeof raw.accountId !== 'string' || raw.accountId === '') fail('accountId is required');
  if (typeof raw.selfScript !== 'string' || raw.selfScript === '') fail('selfScript is required');
  if (!isObject(raw.watched)) fail('watched must be an object');
  if (!isObject(raw.notLive)) fail('notLive must be an object');
  if (!Array.isArray(raw.queues)) fail('queues must be an array');

  for (const [dir, w] of Object.entries(raw.watched)) {
    if (dir in raw.notLive) fail(`${dir} is in both watched and notLive`);
    if (!isObject(w) || typeof w.script !== 'string' || w.script === '') fail(`${dir}: script is required`);
    if (!(w.expectedWrites === 'on' || w.expectedWrites === 'off' || w.expectedWrites === null)) {
      fail(`${dir}: expectedWrites must be "on", "off" or null`);
    }
    if (!Array.isArray(w.crons)) fail(`${dir}: crons must be an array`);
    for (const c of w.crons as unknown[]) {
      if (!isObject(c) || typeof c.cron !== 'string') fail(`${dir}: each cron needs an expression`);
      try {
        cronMatcher(c.cron);
      } catch (err) {
        fail(`${dir}: ${err instanceof Error ? err.message : err}`);
      }
      if (!positive(c.maxGapHours)) fail(`${dir} ${c.cron}: maxGapHours must be a positive number`);
    }
  }
  for (const [dir, reason] of Object.entries(raw.notLive)) {
    if (typeof reason !== 'string' || reason === '') fail(`notLive ${dir}: a reason is required`);
  }
  for (const q of raw.queues as unknown[]) {
    if (!isObject(q) || typeof q.name !== 'string' || q.name === '') fail('each queue needs a name');
    if (!positive(q.maxBacklogAgeHours)) fail(`${q.name}: maxBacklogAgeHours must be a positive number`);
  }
  if (raw.domains !== undefined) {
    const d = raw.domains;
    if (!isObject(d) || typeof d.zone !== 'string' || d.zone === '') fail('domains.zone is required');
    if (!isObject(d.customDomains) || !isObject(d.routes) || !isObject(d.pending)) {
      fail('domains needs customDomains, routes and pending objects');
    }
    for (const [host, script] of Object.entries(d.customDomains)) {
      if (typeof script !== 'string' || script === '') fail(`domains.customDomains ${host}: a script is required`);
      if (host in d.pending) fail(`domains: ${host} is in both customDomains and pending`);
    }
    for (const [pattern, script] of Object.entries(d.routes)) {
      if (!(script === null || (typeof script === 'string' && script !== ''))) fail(`domains.routes ${pattern}: script must be a name or null`);
    }
    for (const [host, p] of Object.entries(d.pending)) {
      if (!isObject(p) || typeof p.script !== 'string' || p.script === '' || typeof p.reason !== 'string' || p.reason === '') {
        fail(`domains.pending ${host}: a script and a reason are required`);
      }
    }
  }
  if (raw.mailchimp !== undefined) {
    const m = raw.mailchimp;
    if (!isObject(m)) fail('mailchimp must be an object');
    if (typeof m.plan !== 'string' || m.plan === '') fail('mailchimp.plan is required');
    if (m.basis !== 'subscribed' && m.basis !== 'contacts') fail('mailchimp.basis must be "subscribed" or "contacts"');
    for (const k of ['limit', 'jumpPerRun'] as const) if (!positive(m[k])) fail(`mailchimp.${k} must be a positive number`);
    for (const k of ['warnPercent', 'sendWarnPercent'] as const) {
      if (!positive(m[k]) || (m[k] as number) > 100) fail(`mailchimp.${k} must be a number from 1 to 100`);
    }
    if (m.contactsRemindEveryDays !== undefined && !positive(m.contactsRemindEveryDays)) {
      fail('mailchimp.contactsRemindEveryDays must be a positive number');
    }
    if (!(m.monthlySendLimit === null || positive(m.monthlySendLimit))) fail('mailchimp.monthlySendLimit must be a positive number or null');
    if (!Array.isArray(m.notify) || !m.notify.every((id) => typeof id === 'string' && /^[UW][A-Z0-9]{2,}$/.test(id))) {
      fail('mailchimp.notify must be an array of Slack user ids (U…), not names or emails');
    }
  }
  if (raw.donationForm !== undefined) {
    const f = raw.donationForm;
    if (!isObject(f) || typeof f.name !== 'string' || !/^[a-z0-9-]+$/.test(f.name)) {
      fail('donationForm.name is required: lowercase letters, digits and hyphens');
    }
    if (Object.keys(f).some((k) => k !== 'name')) fail('donationForm takes only a name; the form token is the DONATION_FORM_TOKEN secret');
  }
  if (raw.heartbeats !== undefined) {
    if (!Array.isArray(raw.heartbeats)) fail('heartbeats must be an array');
    for (const h of raw.heartbeats as unknown[]) {
      if (!isObject(h) || typeof h.subject !== 'string' || h.subject === '' || typeof h.key !== 'string' || h.key === '') {
        fail('each heartbeat needs a subject and a key');
      }
      if (!positive(h.maxAgeHours)) fail(`heartbeat ${h.subject}: maxAgeHours must be a positive number`);
      // A Worker that isn't live can't write its key, so its heartbeat would page falsely.
      const worker = h.subject.split(':')[0]!;
      if (worker in (raw.notLive as Json)) fail(`heartbeat ${h.subject}: ${worker} is in notLive; add the heartbeat when it moves to watched`);
    }
  }
  return raw as unknown as WatchdogConfig;
}
