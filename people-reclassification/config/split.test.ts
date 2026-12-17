import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json is the
// real, complete CRM Sandbox config; svbc.json is production and may hold no sandbox id; and
// cloudflare.config.ts's sandbox mode shares no resource with production. See the design doc
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5. This Worker names columns
// by title, not id, so the id checks here are board ids only.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

// Production ids are placeholders (0) until the production boards exist at cutover; once
// they're real, they must differ from every sandbox id. Either state passes.
const isPlaceholder = (id: unknown) => id === 0;

interface BoardIdSources {
  boards: { live: { boardId: number }; historical: { boardId: number } };
  eventRegistrations: { boardId: number; events: { boardId: number } } | null;
  volunteers: { boardId: number } | null;
  loggedActivities: { boardId: number } | null;
}
const boardIds = (cfg: BoardIdSources): number[] => [
  cfg.boards.live.boardId, cfg.boards.historical.boardId,
  ...(cfg.eventRegistrations ? [cfg.eventRegistrations.boardId, cfg.eventRegistrations.events.boardId] : []),
  ...(cfg.volunteers ? [cfg.volunteers.boardId] : []),
  ...(cfg.loggedActivities ? [cfg.loggedActivities.boardId] : []),
];

describe('config split: board ids', () => {
  it('the sandbox boards are the CRM Sandbox v4 ones', () => {
    expect(sandbox.boards.live.boardId).toBe(18437342592);
    expect(sandbox.boards.historical.boardId).toBe(18437342607);
    expect(boardIds(sandbox).every((id) => id > 0)).toBe(true);
  });

  it('production shares no board with the sandbox, or is still a placeholder', () => {
    const sandboxIds = new Set(boardIds(sandbox));
    for (const id of boardIds(production)) expect(isPlaceholder(id) || !sandboxIds.has(id), String(id)).toBe(true);
  });

  it('the sandbox never raises items on the production IT Requests board', () => {
    expect(sandbox.alerts.itRequests).toBeNull();
    expect(production.alerts.itRequests?.boardId).toBe(8846215481);
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('both use the 100,000-item board limit Monday reports for SVBC (decided 2026-11-03)', () => {
    // 10,000 made the Historical warning, its IT Requests alert and the move headroom fire at a
    // tenth of the real ceiling (production Historical was already at "80%" with 8,037 items).
    expect(production.thresholds.itemsLimit).toBe(100_000);
    expect(sandbox.thresholds.itemsLimit).toBe(100_000);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets ENVIRONMENT only in sandbox mode, requires the webhook JWT in both, and carries no DRY_RUN', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    expect(textBindings(prodConfig)).toEqual({ MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    for (const config of [prodConfig, sandboxConfig]) expect(binding(config, 'DRY_RUN')).toBeUndefined();
  });

  it('has its own FLAGS KV namespace, never production’s', () => {
    expect(binding(sandboxConfig, 'FLAGS')!.id).not.toBe(binding(prodConfig, 'FLAGS')!.id);
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-people-reclassification-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('has its own rate-limit namespace and the same CPU cap and Issues setting as production, and no cron', () => {
    const [, prodLimiter] = bindingsOfType(prodConfig, 'rate-limit')[0]!;
    const [, sbLimiter] = bindingsOfType(sandboxConfig, 'rate-limit')[0]!;
    expect(sbLimiter.namespace).not.toBe(prodLimiter.namespace);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(sandboxConfig.worker.limits).toEqual(prodConfig.worker.limits);
    const issuesEnabled = (config: typeof prodConfig) =>
      (config.worker.observability as { issues?: { enabled?: boolean } } | undefined)?.issues?.enabled;
    expect(issuesEnabled(sandboxConfig)).toBe(true);
    expect(issuesEnabled(prodConfig)).toBe(true);
  });

  it('names the sandbox Worker svbc-people-reclassification-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-people-reclassification-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-people-reclassification');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
