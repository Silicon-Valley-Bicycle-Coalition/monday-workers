import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { cronSubjects, domainSubjects, heartbeatSubjects, writeSwitchSubjects, queueSubjects, type SubjectResult } from './checks';
import { CloudflareApiError, type CloudflareApi, type CronRun } from './cloudflare';
import recorded from '../test/fixtures/cronRuns.json';
import { cloudflareApi } from './cloudflare';
import type { WatchdogConfig } from './config';
import type { SubjectState } from './state';

const NOW = new Date('2026-11-17T19:40:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const cfg: WatchdogConfig = {
  accountId: 'acct',
  selfScript: 'svbc-sync-watchdog',
  watched: {
    'funraise-sync': {
      script: 'svbc-funraise-sync',
      expectedWrites: 'on',
      crons: [{ cron: '0 * * * *', maxGapHours: 3 }, { cron: '0 9 * * *', maxGapHours: 48 }],
    },
    'monday-auth': { script: 'svbc-monday-auth', expectedWrites: null, crons: [] },
    'contact-roles': { script: 'svbc-contact-roles', expectedWrites: 'off', crons: [] },
  },
  notLive: {},
  queues: [{ name: 'funraise-sync-writes', maxBacklogAgeHours: 6 }],
};

const armedLongAgo = (): Map<string, SubjectState> =>
  new Map(
    ['cron:funraise-sync:0 * * * *', 'cron:funraise-sync:0 9 * * *'].map((s) => [
      s,
      { armedAt: hoursAgo(1000).toISOString(), bad: false, lastAlertAt: null, detail: null },
    ]),
  );

// The watchdog's own previous run: what tells an empty dataset from Workers that didn't run.
const own: CronRun = { script: 'svbc-sync-watchdog', at: hoursAgo(1), count: 1 };
const run = (iso: string, count = 1): CronRun => ({ script: 'svbc-funraise-sync', at: new Date(iso), count });

function api(over: Partial<CloudflareApi>): CloudflareApi {
  return {
    cronRuns: async () => [own],
    queueBacklog: async () => ({ count: 0, oldestAgeHours: null }),
    customDomains: async () => [],
    zoneRoutes: async () => [],
    ...over,
  };
}

describe('cronSubjects', () => {
  const HOURLY = 'cron:funraise-sync:0 * * * *';
  const DAILY = 'cron:funraise-sync:0 9 * * *';
  const check = async (runs: CronRun[], states = armedLongAgo()) => {
    const results = await cronSubjects(cfg, api({ cronRuns: async () => [own, ...runs] }), states, NOW);
    return Object.fromEntries(results.map((r) => [r.subject, r]));
  };

  it('no run within maxGapHours is unhealthy with "no run since"', async () => {
    const r = await check([run('2026-11-17T14:00:00Z'), run('2026-11-17T09:00:00Z', 2)]);
    expect(r[HOURLY]!.health).toEqual({ ok: false, detail: 'no run since 2026-11-17T14:00:00.000Z' });
    expect(r[DAILY]!.health).toEqual({ ok: true });
  });

  it("a dead daily job can't hide behind a live hourly one", async () => {
    const r = await check(
      ['2026-11-15T09:00:00Z', '2026-11-16T09:00:00Z', '2026-11-17T09:00:00Z', '2026-11-17T19:00:00Z'].map((m) => run(m, 1)),
    );
    expect(r[HOURLY]!.health).toEqual({ ok: true });
    expect(r[DAILY]!.health).toEqual({ ok: false, detail: 'no run in the last 48 h' });
  });

  it('a live daily job does not keep a dead hourly one healthy', async () => {
    const r = await check([run('2026-11-17T09:00:00Z', 1), run('2026-11-16T09:00:00Z', 2)]);
    expect(r[HOURLY]!.health).toMatchObject({ ok: false });
    expect(r[DAILY]!.health).toEqual({ ok: true });
  });

  it('asks once, for every watched script with crons and itself, over the longest gap', async () => {
    const asked: { scripts: string[]; since: string }[] = [];
    await cronSubjects(cfg, api({ cronRuns: async (scripts, since) => { asked.push({ scripts, since: since.toISOString() }); return [own]; } }), armedLongAgo(), NOW);
    expect(asked).toEqual([{ scripts: ['svbc-funraise-sync', 'svbc-sync-watchdog'], since: hoursAgo(48).toISOString() }]);
  });

  it('an empty dataset is check-failed, never "no run" (live 2026-11-17 to 11-23: every cron alerted daily)', async () => {
    const results = await cronSubjects(cfg, api({ cronRuns: async () => [] }), armedLongAgo(), NOW);
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.health).toBe('check-failed');
      expect(r.error).toMatch(/no cron runs/);
    }
  });

  it('a dataset that stopped updating is check-failed', async () => {
    const stale = [{ ...own, at: hoursAgo(2.5) }, run('2026-11-17T17:00:00Z')];
    const results = await cronSubjects(cfg, api({ cronRuns: async () => stale }), armedLongAgo(), NOW);
    expect(results.every((r) => r.health === 'check-failed')).toBe(true);
  });

  it('when only the watchdog itself has run, the other Workers are reported as not running', async () => {
    const r = await check([]);
    expect(r[HOURLY]!.health).toEqual({ ok: false, detail: 'no run in the last 3 h' });
    expect(r[DAILY]!.health).toEqual({ ok: false, detail: 'no run in the last 48 h' });
  });

  it('judges the recorded live response healthy', async () => {
    const now = new Date('2026-11-23T10:05:00Z');
    const fetcher = (async () => new Response(JSON.stringify(recorded))) as unknown as typeof fetch;
    const results = await cronSubjects(cfg, cloudflareApi('acct', 'tok', fetcher, () => now), armedLongAgo(), now);
    expect(results.map((r) => r.health)).toEqual([{ ok: true }, { ok: true }]);
  });

  it('asks nothing when no cron is watched (sandbox)', async () => {
    const none = { ...cfg, watched: { 'monday-auth': cfg.watched['monday-auth']! } };
    const results = await cronSubjects(none, api({ cronRuns: async () => { throw new Error('called'); } }), new Map(), NOW);
    expect(results).toEqual([]);
  });

  it('a subject armed less than maxGapHours ago is ok even with no runs', async () => {
    const states = new Map<string, SubjectState>([
      [HOURLY, { armedAt: hoursAgo(1).toISOString(), bad: false, lastAlertAt: null, detail: null }],
    ]);
    expect((await check([], states))[HOURLY]!.health).toEqual({ ok: true });
  });

  it('a subject never seen before is ok (it arms now)', async () => {
    const r = await check([], new Map());
    expect(r[HOURLY]!.health).toEqual({ ok: true });
    expect(r[DAILY]!.health).toEqual({ ok: true });
  });

  it('an API error is check-failed for every cron', async () => {
    const results = await cronSubjects(cfg, api({ cronRuns: async () => { throw new CloudflareApiError('boom'); } }), armedLongAgo(), NOW);
    expect(results.map((r) => [r.health, r.error])).toEqual([['check-failed', 'boom'], ['check-failed', 'boom']]);
  });
});

describe('writeSwitchSubjects', () => {
  it('missing key reads as off and is unhealthy when expected on', async () => {
    const flags = env.FLAGS;
    await flags.delete('funraise-sync:writes');
    const results = await writeSwitchSubjects(cfg, flags);
    expect(results.find((r) => r.subject === 'writes:funraise-sync')!.health).toEqual({ ok: false, detail: 'writes are off, expected on' });
  });

  it('value equal to expectedWrites is ok; Workers with expectedWrites null are skipped', async () => {
    const flags = env.FLAGS;
    await flags.put('funraise-sync:writes', 'on');
    const results = await writeSwitchSubjects(cfg, flags);
    expect(results.map((r) => r.subject).sort()).toEqual(['writes:contact-roles', 'writes:funraise-sync']);
    expect(results.every((r) => r.health !== 'check-failed' && r.health.ok)).toBe(true);
  });

  it('a KV get that throws gives check-failed, not unhealthy', async () => {
    const broken = { get: async () => { throw new Error('KV unavailable'); } } as unknown as KVNamespace;
    const results = await writeSwitchSubjects(cfg, broken);
    expect(results.every((r) => r.health === 'check-failed')).toBe(true);
  });
});

describe('queueSubjects', () => {
  it('backlog older than maxBacklogAgeHours is unhealthy with count', async () => {
    const results = await queueSubjects(cfg, api({ queueBacklog: async () => ({ count: 12, oldestAgeHours: 7.5 }) }));
    expect(results[0]).toEqual({ subject: 'queue:funraise-sync-writes', health: { ok: false, detail: '12 messages waiting, oldest 7.5 h' } });
  });

  it('an empty or younger backlog is ok', async () => {
    expect((await queueSubjects(cfg, api({})))[0]!.health).toEqual({ ok: true });
    expect((await queueSubjects(cfg, api({ queueBacklog: async () => ({ count: 3, oldestAgeHours: 1 }) })))[0]!.health).toEqual({ ok: true });
  });

  it('an API error is check-failed', async () => {
    const results = await queueSubjects(cfg, api({ queueBacklog: async () => { throw new CloudflareApiError('down'); } }));
    expect(results[0]!.health).toBe('check-failed');
    expect(results[0]!.error).toContain('down');
  });
});

describe('domainSubjects', () => {
  const ZONE = 'z1';
  const withDomains: WatchdogConfig = {
    ...cfg,
    domains: {
      zone: 'example.org',
      customDomains: { 'member.example.org': 'svbc-member-portal', 'member.sandbox.example.org': 'svbc-member-portal-sandbox' },
      routes: {},
      pending: { 'nearby.sandbox.example.org': { script: 'svbc-nearby-search-sandbox', reason: 'not yet' } },
    },
  };
  const live = [
    { hostname: 'member.example.org', service: 'svbc-member-portal', zoneId: ZONE },
    { hostname: 'member.sandbox.example.org', service: 'svbc-member-portal-sandbox', zoneId: ZONE },
  ];
  const detailOf = (r: SubjectResult[]) => (r[0]!.health as { ok: false; detail: string }).detail;

  it('no domains config, no subject', async () => {
    expect(await domainSubjects(cfg, api({}))).toEqual([]);
  });

  it('matching domains and no routes is ok, and asks for the zone it found', async () => {
    const asked: string[] = [];
    const r = await domainSubjects(withDomains, api({ customDomains: async () => live, zoneRoutes: async (id) => { asked.push(id); return []; } }));
    expect(r).toEqual([{ subject: 'domains:example.org', health: { ok: true } }]);
    expect(asked).toEqual([ZONE]);
  });

  it('a pending hostname is fine absent or on its own Worker, not on another', async () => {
    const pendingOn = (service: string) => [...live, { hostname: 'nearby.sandbox.example.org', service, zoneId: ZONE }];
    expect((await domainSubjects(withDomains, api({ customDomains: async () => pendingOn('svbc-nearby-search-sandbox') })))[0]!.health).toEqual({ ok: true });
    expect(detailOf(await domainSubjects(withDomains, api({ customDomains: async () => pendingOn('svbc-x-sandbox') })))).toBe(
      'custom domain nearby.sandbox.example.org -> svbc-x-sandbox (expected svbc-nearby-search-sandbox)',
    );
  });

  it('a production hostname moved to a sandbox Worker, an extra domain and a missing one are all listed, sorted', async () => {
    const r = await domainSubjects(
      withDomains,
      api({
        customDomains: async () => [
          { hostname: 'member.example.org', service: 'svbc-member-portal-sandbox', zoneId: ZONE },
          { hostname: 'donate.example.org', service: 'svbc-funraise-sync-sandbox', zoneId: ZONE },
        ],
      }),
    );
    expect(detailOf(r)).toBe(
      'custom domain member.example.org -> svbc-member-portal-sandbox (expected svbc-member-portal); ' +
        'custom domain member.sandbox.example.org missing (expected svbc-member-portal-sandbox); ' +
        'unexpected custom domain donate.example.org -> svbc-funraise-sync-sandbox',
    );
  });

  it('any route on the zone is unexpected: a route runs before the Custom Domain', async () => {
    const r = await domainSubjects(
      withDomains,
      api({ customDomains: async () => live, zoneRoutes: async () => [{ pattern: 'member.example.org/*', script: 'svbc-member-portal-sandbox' }, { pattern: 'example.org/x', script: null }] }),
    );
    expect(detailOf(r)).toBe('unexpected route example.org/x -> no Worker; unexpected route member.example.org/* -> svbc-member-portal-sandbox');
  });

  it('an expected route must be there and on its Worker', async () => {
    const c: WatchdogConfig = { ...withDomains, domains: { ...withDomains.domains!, routes: { 'example.org/api/*': 'svbc-api' } } };
    expect(detailOf(await domainSubjects(c, api({ customDomains: async () => live })))).toBe('route example.org/api/* missing (expected svbc-api)');
    expect(
      detailOf(await domainSubjects(c, api({ customDomains: async () => live, zoneRoutes: async () => [{ pattern: 'example.org/api/*', script: 'svbc-api-sandbox' }] }))),
    ).toBe('route example.org/api/* -> svbc-api-sandbox (expected svbc-api)');
  });

  it('no Custom Domains at all is bad, and says the routes went unchecked', async () => {
    const r = await domainSubjects(withDomains, api({ zoneRoutes: async () => { throw new Error('should not be called'); } }));
    expect(detailOf(r)).toContain('zone routes not checked');
    expect(detailOf(r)).toContain('custom domain member.example.org missing');
  });

  it('an API error is check-failed, never ok', async () => {
    const r = await domainSubjects(withDomains, api({ customDomains: async () => live, zoneRoutes: async () => { throw new CloudflareApiError('403'); } }));
    expect(r[0]!.health).toBe('check-failed');
    expect(r[0]!.error).toContain('403');
  });
});

describe('heartbeatSubjects', () => {
  const SUBJECT = 'dtd-sync:weekly';
  const KEY = 'dtd-sync:weekly-done';
  const hcfg: WatchdogConfig = { ...cfg, heartbeats: [{ subject: SUBJECT, key: KEY, maxAgeHours: 192 }] };
  const armed = (h: number) => new Map<string, SubjectState>([[SUBJECT, { armedAt: hoursAgo(h).toISOString(), bad: false, lastAlertAt: null, detail: null }]]);

  it('fresh heartbeat ok', async () => {
    await env.FLAGS.put(KEY, hoursAgo(30).toISOString());
    expect(await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(1000))).toEqual([{ subject: SUBJECT, health: { ok: true } }]);
  });

  it('older than 192 h is not ok, with the days since', async () => {
    await env.FLAGS.put(KEY, hoursAgo(9.5 * 24).toISOString());
    expect(await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(1000))).toEqual([
      { subject: SUBJECT, health: { ok: false, detail: 'last done 9 days ago' } },
    ]);
  });

  it('exactly 192 h is still ok', async () => {
    await env.FLAGS.put(KEY, hoursAgo(192).toISOString());
    const [r] = await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(1000));
    expect(r!.health).toEqual({ ok: true });
  });

  it('missing key is ok until armed for longer than maxAgeHours', async () => {
    await env.FLAGS.delete(KEY);
    expect((await heartbeatSubjects(hcfg, env.FLAGS, NOW, new Map()))[0]!.health).toEqual({ ok: true });
    expect((await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(100)))[0]!.health).toEqual({ ok: true });
    const [late] = await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(200));
    expect(late!.health).toEqual({ ok: false, detail: 'never done in the last 8 days' });
  });

  it('a stale key is judged from the later of it and armedAt', async () => {
    await env.FLAGS.put(KEY, hoursAgo(400).toISOString());
    expect((await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(10)))[0]!.health).toEqual({ ok: true });
  });

  it('an unreadable value or a KV error is check-failed', async () => {
    await env.FLAGS.put(KEY, 'not a date');
    expect((await heartbeatSubjects(hcfg, env.FLAGS, NOW, armed(1000)))[0]!.health).toBe('check-failed');
    const broken = { get: async () => { throw new Error('KV unavailable'); } } as unknown as KVNamespace;
    expect((await heartbeatSubjects(hcfg, broken, NOW, armed(1000)))[0]!.health).toBe('check-failed');
  });

  it('no heartbeats configured gives no subjects', async () => {
    expect(await heartbeatSubjects(cfg, env.FLAGS, NOW)).toEqual([]);
  });
});
