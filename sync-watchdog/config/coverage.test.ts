import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import flagsScript from '../../scripts/check-worker-flags.mjs?raw';
import { configFor, configModes, crons, domains, evaluateConfig, queueProducers, routes, type WorkerConfig } from '../test/cloudflareConfig';

// Keeps config/svbc.json in step with the repo: every production cron in any Worker's
// cloudflare.config.ts is either watched (with a gap long enough for its schedule) or listed in
// notLive with a reason. Taking a Worker live fails here until it moves to `watched`.
// Design: docs/superpowers/specs/2026-11-17-sync-failure-alerting-design.md.

interface CronWatch { cron: string; maxGapHours: number }
interface Watched { script: string; expectedWrites: string | null; crons: CronWatch[] }
const cfg = production as unknown as {
  watched: Record<string, Watched>;
  notLive: Record<string, string>;
  queues: { name: string; maxBacklogAgeHours: number }[];
  domains: { zone: string; customDomains: Record<string, string>; routes: Record<string, string | null>; pending: Record<string, { script: string }> };
};

// Every Worker's cloudflare.config.ts, evaluated here (node:fs is unavailable in the test runtime):
// the default export (the config function) and the source, whose `case "<mode>":` labels list its modes.
const defines = import.meta.glob('../../*/cloudflare.config.ts', { import: 'default', eager: true }) as Record<string, unknown>;
const sources = import.meta.glob('../../*/cloudflare.config.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
// Vite resolves this Worker's own file as `../cloudflare.config.ts`, so it shows up as `..`.
const dirOf = (path: string) => path.split('/').at(-2)!;
const modesOf = (path: string) => configModes(sources[path]!);

// Production (no --mode) config of every other Worker, by directory.
const workers: Record<string, WorkerConfig> = Object.fromEntries(
  Object.entries(defines)
    .filter(([path]) => dirOf(path) !== 'sync-watchdog' && dirOf(path) !== '..')
    .map(([path, define]) => [dirOf(path), evaluateConfig(define, 'production')] as const),
);

// hostname -> script for every Custom Domain, and every plain route pattern, in every mode of every
// Worker (member-portal's writer and local modes included). Each mode lists its own domains.
const declaredDomains = new Map<string, string>();
const declaredRoutes: string[] = [];
for (const [path, define] of Object.entries(defines)) {
  for (const mode of modesOf(path)) {
    const config = evaluateConfig(define, mode);
    for (const host of domains(config)) declaredDomains.set(host, config.worker.name);
    declaredRoutes.push(...routes(config));
  }
}

// Custom Domains whose Worker is built in another SVBC repository, so no cloudflare.config.ts here
// declares them. The new public website publishes to its sandbox from bikesiliconvalley.org's repo.
const otherRepos: Record<string, string> = {
  'sandbox.bikesiliconvalley.org': 'svbc-website',
  'www.sandbox.bikesiliconvalley.org': 'svbc-website',
};

const producers = (w: WorkerConfig): string[] => queueProducers(w).map((p) => p.queue);

const inScope = JSON.parse(
  (/export const IN_SCOPE = (\[[^\]]*\])/.exec(flagsScript)?.[1] ?? '[]').replace(/'/g, '"').replace(/,\s*\]/, ']'),
) as string[];

// Hours between runs for the expression shapes in use: `*/N * * * *`, `M * * * *`,
// `M H * * *`, `M H * * D`.
function intervalHours(cron: string): number {
  const [min, hour, , , dow] = cron.split(' ');
  if (min!.startsWith('*/')) return Number(min!.slice(2)) / 60;
  if (hour === '*') return 1;
  if (hour!.startsWith('*/')) return Number(hour!.slice(2));
  if (dow !== '*') return 168;
  return 24;
}
const floorHours = (cron: string): number => {
  const i = intervalHours(cron);
  return i < 24 ? 3 : i < 168 ? 30 : 192;
};

describe('watchdog coverage', () => {
  it('finds the repo Workers', () => {
    expect(Object.keys(workers)).toContain('funraise-sync');
    expect(Object.keys(workers)).toContain('member-portal');
    expect(inScope).toContain('funraise-sync');
  });

  it('reads every mode of a multi-mode Worker', () => {
    const portal = Object.keys(sources).find((path) => dirOf(path) === 'member-portal')!;
    expect(modesOf(portal)).toEqual(expect.arrayContaining(['production', 'sandbox', 'writer', 'writer-sandbox', 'local']));
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });

  it('selfScript is this Worker in each mode', () => {
    expect(production.selfScript).toBe(configFor('production').worker.name);
    expect(sandbox.selfScript).toBe(configFor('sandbox').worker.name);
  });

  it('every Worker with production crons is watched or notLive, never both', () => {
    for (const [dir, w] of Object.entries(workers)) {
      const watched = dir in cfg.watched;
      const notLive = dir in cfg.notLive;
      expect(watched && notLive, `${dir} is in both watched and notLive`).toBe(false);
      if (crons(w).length > 0) expect(watched || notLive, `${dir} has production crons but is in neither list`).toBe(true);
    }
  });

  it('every watched cron matches a production cron of that Worker', () => {
    for (const [dir, watch] of Object.entries(cfg.watched)) {
      const w = workers[dir];
      expect(w, `${dir} has no cloudflare.config.ts`).toBeDefined();
      expect(watch.script).toBe(w!.worker.name);
      expect(watch.crons.map((c) => c.cron).sort(), dir).toEqual([...crons(w!)].sort());
    }
  });

  it('every maxGapHours is at least the cron interval and its floor', () => {
    for (const [dir, watch] of Object.entries(cfg.watched)) {
      for (const c of watch.crons) {
        expect(c.maxGapHours, `${dir} ${c.cron}`).toBeGreaterThanOrEqual(Math.max(intervalHours(c.cron), floorHours(c.cron)));
      }
    }
  });

  it('expectedWrites is null exactly when the Worker has no write switch', () => {
    for (const [dir, watch] of Object.entries(cfg.watched)) {
      expect(watch.expectedWrites === null, dir).toBe(!inScope.includes(dir));
    }
  });

  it('every queue is a production producer queue of a watched Worker', () => {
    const known = Object.keys(cfg.watched).flatMap((dir) => (workers[dir] ? producers(workers[dir]) : []));
    for (const q of cfg.queues) expect(known, q.name).toContain(q.name);
  });

  it('domains lists every Custom Domain in any mode of any cloudflare.config.ts, on its script, and nothing else but otherRepos', () => {
    const expected = new Map([
      ...Object.entries(cfg.domains.customDomains),
      ...Object.entries(cfg.domains.pending).map(([h, p]) => [h, p.script] as const),
    ]);
    expect(declaredDomains.size).toBeGreaterThan(5);
    expect(Object.fromEntries([...expected].sort())).toEqual(
      Object.fromEntries([...declaredDomains, ...Object.entries(otherRepos)].sort()),
    );
    for (const host of Object.keys(otherRepos)) expect(declaredDomains.has(host), host).toBe(false);
    for (const host of declaredDomains.keys()) expect(host.endsWith(`.${cfg.domains.zone}`), host).toBe(true);
  });

  it('domains.routes matches the plain routes (fetch triggers) in cloudflare.config.ts files', () => {
    expect(Object.keys(cfg.domains.routes).sort()).toEqual([...declaredRoutes].sort());
  });
});
