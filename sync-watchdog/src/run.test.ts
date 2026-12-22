import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { runWatchdog, type RunDeps } from './run';
import { CloudflareApiError, type CloudflareApi } from './cloudflare';
import type { WatchdogConfig } from './config';
import type { SubjectState } from './state';

const TUESDAY = new Date('2026-11-17T19:40:00Z');
const MONDAY_1640 = new Date('2026-11-16T16:40:00Z');
const LONG_AGO = '2026-10-01T00:00:00.000Z';
const WEBHOOK = 'https://hooks.slack.test/services/x';
const BILLING = 'https://hooks.slack.test/services/billing';

const cfg: WatchdogConfig = {
  accountId: 'acct',
  selfScript: 'svbc-sync-watchdog',
  watched: { 'funraise-sync': { script: 'svbc-funraise-sync', expectedWrites: 'on', crons: [{ cron: '0 * * * *', maxGapHours: 3 }] } },
  notLive: {},
  queues: [{ name: 'funraise-sync-writes', maxBacklogAgeHours: 6 }],
};
const SUBJECTS = ['cron:funraise-sync:0 * * * *', 'writes:funraise-sync', 'queue:funraise-sync-writes'];

const healthyApi = (now: Date): CloudflareApi => ({
  // The latest top of the hour, which is when the watched `0 * * * *` fires.
  cronRuns: async () => [{ script: 'svbc-funraise-sync', at: new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000), count: 1 }],
  queueBacklog: async () => ({ count: 0, oldestAgeHours: null }),
  customDomains: async () => [],
  zoneRoutes: async () => [],
});

let slack: { status: number; posts: string[]; billing: string[] };
let errors: string[];

async function armAll(over: Partial<SubjectState> = {}) {
  for (const s of SUBJECTS) {
    await env.STATE.put(`subject:${s}`, JSON.stringify({ armedAt: LONG_AGO, bad: false, lastAlertAt: null, detail: null, ...over }));
  }
}
const stateOf = async (s: string) => JSON.parse((await env.STATE.get(`subject:${s}`))!) as SubjectState;

function deps(over: Partial<RunDeps> = {}): RunDeps {
  const now = over.now ?? TUESDAY;
  return { cfg, api: healthyApi(now), flags: env.FLAGS, state: env.STATE, slackWebhookUrl: WEBHOOK, now, environment: 'production', ...over };
}

beforeEach(async () => {
  slack = { status: 200, posts: [], billing: [] };
  errors = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect([WEBHOOK, BILLING]).toContain(url);
    (url === BILLING ? slack.billing : slack.posts).push((JSON.parse(String(init.body)) as { text: string }).text);
    return new Response('ok', { status: slack.status });
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const s of SUBJECTS) await env.STATE.delete(`subject:${s}`);
  await env.FLAGS.put('funraise-sync:writes', 'on');
});
afterEach(() => vi.restoreAllMocks());

describe('runWatchdog', () => {
  it('posts one message per state change and stores state under "subject:<subject>"', async () => {
    await armAll();
    await env.FLAGS.put('funraise-sync:writes', 'hold');
    await runWatchdog(deps());
    expect(slack.posts).toEqual(['sync-watchdog: writes:funraise-sync: writes are hold, expected on']);
    const s = await stateOf('writes:funraise-sync');
    expect(s.bad).toBe(true);
    expect(s.lastAlertAt).toBe(TUESDAY.toISOString());
    await runWatchdog(deps({ now: new Date(TUESDAY.getTime() + 3_600_000) }));
    expect(slack.posts).toHaveLength(1);
  });

  it('a failed Slack POST leaves lastAlertAt unset so the next run posts again', async () => {
    await armAll();
    await env.FLAGS.put('funraise-sync:writes', 'off');
    slack.status = 500;
    await runWatchdog(deps());
    expect((await stateOf('writes:funraise-sync')).lastAlertAt).toBeNull();
    slack.status = 200;
    await runWatchdog(deps({ now: new Date(TUESDAY.getTime() + 3_600_000) }));
    expect(slack.posts).toHaveLength(2);
    expect((await stateOf('writes:funraise-sync')).lastAlertAt).not.toBeNull();
  });

  it('check-failed subjects keep their previous state and log one console.error naming them', async () => {
    await armAll({ bad: true, lastAlertAt: LONG_AGO, detail: '3 messages waiting, oldest 9.0 h' });
    const api: CloudflareApi = { ...healthyApi(TUESDAY), queueBacklog: async () => { throw new CloudflareApiError('metrics down'); } };
    await runWatchdog(deps({ api }));
    expect((await stateOf('queue:funraise-sync-writes')).bad).toBe(true);
    expect(slack.posts.some((p) => p.includes('queue:funraise-sync-writes'))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('queue:funraise-sync-writes');
    expect(errors[0]).toContain('metrics down');
  });

  it('a stale heartbeat posts through the run', async () => {
    await armAll();
    const hb = { ...cfg, heartbeats: [{ subject: 'dtd-sync:weekly', key: 'dtd-sync:weekly-done', maxAgeHours: 192 }] };
    await env.STATE.put('subject:dtd-sync:weekly', JSON.stringify({ armedAt: LONG_AGO, bad: false, lastAlertAt: null, detail: null }));
    try {
      await env.FLAGS.put('dtd-sync:weekly-done', new Date(TUESDAY.getTime() - 10 * 24 * 3_600_000).toISOString());
      await runWatchdog(deps({ cfg: hb }));
      expect(slack.posts).toEqual(['sync-watchdog: dtd-sync:weekly: last done 10 days ago']);
    } finally {
      await env.STATE.delete('subject:dtd-sync:weekly');
      await env.FLAGS.delete('dtd-sync:weekly-done');
    }
  });

  it('heartbeat posts on Monday at 16:xx UTC only', async () => {
    await armAll();
    await runWatchdog(deps());
    expect(slack.posts).toEqual([]);
    await runWatchdog(deps({ now: MONDAY_1640, api: healthyApi(MONDAY_1640) }));
    expect(slack.posts).toEqual(['sync-watchdog: running, 3 of 3 subjects healthy']);
  });

  it('sandbox environment never posts to Slack', async () => {
    await armAll();
    await env.FLAGS.put('funraise-sync:writes', 'off');
    await runWatchdog(deps({ environment: 'sandbox', now: MONDAY_1640, api: healthyApi(MONDAY_1640) }));
    expect(slack.posts).toEqual([]);
  });

  describe('snapshot:latest', () => {
    type Snap = { runAt: string; subjects: { subject: string; status: string; detail?: string }[] };
    const snapshot = async () => JSON.parse((await env.STATE.get('snapshot:latest'))!) as Snap;
    const bySubject = (s: Snap) => Object.fromEntries(s.subjects.map((x) => [x.subject, x]));
    beforeEach(async () => { await env.STATE.delete('snapshot:latest'); });

    it('writes a snapshot of every subject', async () => {
      await armAll();
      await runWatchdog(deps());
      const s = await snapshot();
      expect(s.runAt).toBe(TUESDAY.toISOString());
      expect(bySubject(s)).toEqual(Object.fromEntries(SUBJECTS.map((x) => [x, { subject: x, status: 'ok' }])));
    });

    it('snapshot carries bad detail and check-failed error', async () => {
      await armAll();
      await env.FLAGS.put('funraise-sync:writes', 'hold');
      const api: CloudflareApi = { ...healthyApi(TUESDAY), cronRuns: async () => { throw new Error('boom'); } };
      await runWatchdog(deps({ api }));
      const s = bySubject(await snapshot());
      expect(s['cron:funraise-sync:0 * * * *']).toEqual({ subject: 'cron:funraise-sync:0 * * * *', status: 'check-failed', detail: 'boom' });
      expect(s['writes:funraise-sync']).toEqual({ subject: 'writes:funraise-sync', status: 'bad', detail: 'writes are hold, expected on' });
    });

    it("a failed snapshot write doesn't stop alerts", async () => {
      await armAll();
      await env.FLAGS.put('funraise-sync:writes', 'hold');
      const state = {
        get: env.STATE.get.bind(env.STATE),
        put: (k: string, v: string) => (k === 'snapshot:latest' ? Promise.reject(new Error('kv down')) : env.STATE.put(k, v)),
      } as unknown as KVNamespace;
      await runWatchdog(deps({ state }));
      expect(slack.posts).toEqual(['sync-watchdog: writes:funraise-sync: writes are hold, expected on']);
      expect(errors.some((e) => e.startsWith('sync-watchdog: snapshot write failed'))).toBe(true);
    });

    it('sandbox writes a snapshot too', async () => {
      await armAll();
      await runWatchdog(deps({ environment: 'sandbox' }));
      expect(await env.STATE.get('snapshot:latest')).not.toBeNull();
    });
  });

  it('mentions mailchimp.notify on billing alerts, not on their recovery or on other subjects', async () => {
    const billing: WatchdogConfig = {
      ...cfg,
      mailchimp: {
        plan: 'Standard 25,000',
        basis: 'contacts',
        limit: 25_000,
        warnPercent: 90,
        jumpPerRun: 1_000,
        monthlySendLimit: null,
        sendWarnPercent: 80,
        notify: ['U067Q6LT8AW'],
      },
    };
    const at = (contacts: number) => ({
      usage: async () => ({ subscribed: 0, contacts, audiences: 1, sendsThisMonth: 0, monthStart: '', readAt: '' }),
    });
    await armAll();
    for (const s of ['mailchimp:contacts', 'mailchimp:jump']) {
      await env.STATE.put(`subject:${s}`, JSON.stringify({ armedAt: LONG_AGO, bad: false, lastAlertAt: null, detail: null }));
    }
    await env.STATE.delete('mailchimp:last-count');
    await env.FLAGS.put('funraise-sync:writes', 'off');
    await runWatchdog(deps({ cfg: billing, mailchimpUsage: at(23_084) }));
    expect(slack.posts).toEqual([
      'sync-watchdog: writes:funraise-sync: writes are off, expected on',
      '<@U067Q6LT8AW> sync-watchdog: mailchimp:contacts: 23,084 contacts, 92% of the 25,000 on Standard 25,000 (alerts from 90%)',
    ]);
    slack.posts = [];
    await runWatchdog(deps({ cfg: billing, mailchimpUsage: at(20_000), now: new Date(TUESDAY.getTime() + 3_600_000) }));
    expect(slack.posts).toEqual(['sync-watchdog: mailchimp:contacts recovered']);
  });

  it('sends billing alerts to billingWebhookUrl when set, and everything else to the main webhook', async () => {
    const billing: WatchdogConfig = {
      ...cfg,
      mailchimp: {
        plan: 'Standard 25,000',
        basis: 'contacts',
        limit: 25_000,
        warnPercent: 90,
        jumpPerRun: 1_000,
        monthlySendLimit: null,
        sendWarnPercent: 80,
        notify: ['U067Q6LT8AW'],
      },
    };
    await armAll();
    for (const s of ['mailchimp:contacts', 'mailchimp:jump']) {
      await env.STATE.put(`subject:${s}`, JSON.stringify({ armedAt: LONG_AGO, bad: false, lastAlertAt: null, detail: null }));
    }
    await env.STATE.delete('mailchimp:last-count');
    await env.FLAGS.put('funraise-sync:writes', 'off');
    const usage = { usage: async () => ({ subscribed: 0, contacts: 23_084, audiences: 1, sendsThisMonth: 0, monthStart: '', readAt: '' }) };
    await runWatchdog(deps({ cfg: billing, mailchimpUsage: usage, billingWebhookUrl: BILLING }));
    expect(slack.posts).toEqual(['sync-watchdog: writes:funraise-sync: writes are off, expected on']);
    expect(slack.billing).toEqual([
      '<@U067Q6LT8AW> sync-watchdog: mailchimp:contacts: 23,084 contacts, 92% of the 25,000 on Standard 25,000 (alerts from 90%)',
    ]);
    expect((await stateOf('mailchimp:contacts')).lastAlertAt).toBe(TUESDAY.toISOString());
  });

  it('reminds weekly about mailchimp:contacts and daily about everything else, from the state already stored', async () => {
    const billing: WatchdogConfig = {
      ...cfg,
      mailchimp: {
        plan: 'Standard 25,000',
        basis: 'contacts',
        limit: 25_000,
        warnPercent: 90,
        contactsRemindEveryDays: 7,
        jumpPerRun: 1_000,
        monthlySendLimit: 300_000,
        sendWarnPercent: 80,
        notify: [],
      },
    };
    // Over on contacts and on sends, both already alerted by a build with no weekly setting.
    const alerted = { armedAt: LONG_AGO, bad: true, lastAlertAt: TUESDAY.toISOString(), detail: 'x' };
    await armAll();
    await env.STATE.put('subject:mailchimp:contacts', JSON.stringify(alerted));
    await env.STATE.put('subject:mailchimp:sends', JSON.stringify(alerted));
    await env.STATE.put('subject:writes:funraise-sync', JSON.stringify(alerted));
    await env.STATE.delete('mailchimp:last-count');
    await env.FLAGS.put('funraise-sync:writes', 'hold');
    const mailchimpUsage = { usage: async () => ({ subscribed: 0, contacts: 25_868, audiences: 1, sendsThisMonth: 290_000, monthStart: '', readAt: '' }) };
    const remindedAfter = async (days: number) => {
      slack.posts = [];
      await runWatchdog(deps({ cfg: billing, mailchimpUsage, now: new Date(TUESDAY.getTime() + days * 86_400_000) }));
      return slack.posts.flatMap((p) => /^sync-watchdog: (\S+) still failing/.exec(p)?.[1] ?? []).sort();
    };
    expect(await remindedAfter(1)).toEqual(['mailchimp:sends', 'writes:funraise-sync']);
    expect(await remindedAfter(7)).toEqual(['mailchimp:contacts', 'mailchimp:sends', 'writes:funraise-sync']);
    expect((await stateOf('mailchimp:contacts')).lastAlertAt).toBe(new Date(TUESDAY.getTime() + 7 * 86_400_000).toISOString());
    expect(await remindedAfter(8)).toEqual(['mailchimp:sends', 'writes:funraise-sync']);
  });

  it('messages start with "sync-watchdog:" and contain no @', async () => {
    await armAll();
    await env.FLAGS.put('funraise-sync:writes', 'off');
    await runWatchdog(deps({ now: MONDAY_1640, api: healthyApi(MONDAY_1640) }));
    expect(slack.posts.length).toBeGreaterThan(0);
    for (const p of slack.posts) {
      expect(p.startsWith('sync-watchdog:')).toBe(true);
      expect(p).not.toContain('@');
    }
  });
});
