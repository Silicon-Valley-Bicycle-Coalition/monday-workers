// Reads cloudflare.config.ts one mode at a time, the way `cf` does, so tests can check what
// `cf deploy` would deploy (for example, that the sandbox and production share no resource).
import config from '../cloudflare.config';

export type Binding = { type: string; [key: string]: unknown };
export type Trigger = { type: string; [key: string]: unknown };
export interface QueueTrigger extends Trigger {
  type: 'queue';
  name: string;
  deadLetterQueue?: string;
  maxBatchSize?: number;
  maxBatchTimeout?: number;
  maxConcurrency?: number;
  maxRetries?: number;
  retryDelay?: number;
}
export interface WorkerConfig {
  accountId?: string;
  worker: {
    name: string;
    entrypoint?: string;
    compatibilityDate?: string;
    workersDev?: boolean;
    previewUrls?: boolean;
    domains?: (string | { hostname: string })[];
    limits?: { cpuMs?: number; subrequests?: number };
    triggers?: Trigger[];
    env?: Record<string, Binding>;
    [key: string]: unknown;
  };
}

/** The config for one mode: "production" (cf's default, no --mode) or a mode such as "sandbox". */
export function configFor(mode: string): WorkerConfig {
  return evaluateConfig(config, mode);
}

/**
 * Evaluates any Worker's cloudflare.config.ts default export for one mode, the way configFor does
 * for this Worker's own. config/coverage.test.ts uses it on every Worker in the repo.
 */
export function evaluateConfig(define: unknown, mode: string): WorkerConfig {
  const ctx = { mode: mode === 'production' ? undefined : mode, isPreview: false };
  return (typeof define === 'function' ? define(ctx) : define) as WorkerConfig;
}

/**
 * The modes a cloudflare.config.ts handles, read from its source's `case "<mode>":` labels, as
 * scripts/lib/cloudflare-config.mjs configModes does. "test" (Vitest's mode) is left out: it is
 * production under another name.
 */
export function configModes(source: string): string[] {
  const modes = [...source.matchAll(/^\s*case "([^"]+)":/gm)].map((m) => m[1]!).filter((m) => m !== 'test');
  return modes.length ? [...new Set(modes)] : ['production'];
}

/** Plain (non-Custom-Domain) route patterns (triggers.fetch). */
export const routes = (config: WorkerConfig): string[] =>
  (config.worker.triggers ?? []).filter((t) => t.type === 'fetch').map((t) => t.pattern as string);

/** One binding from worker.env, or undefined. */
export const binding = <T extends Binding = Binding>(config: WorkerConfig, name: string): T | undefined =>
  config.worker.env?.[name] as T | undefined;

/** worker.env bindings of one type (kv, d1, queue, worker, rate-limit, text, ...), as [name, binding] pairs. */
export const bindingsOfType = <T extends Binding = Binding>(config: WorkerConfig, type: string): [string, T][] =>
  Object.entries(config.worker.env ?? {}).filter(([, b]) => b.type === type) as [string, T][];

/** Text bindings (Wrangler's `vars`) as a plain name → value object. */
export const textBindings = (config: WorkerConfig): Record<string, unknown> =>
  Object.fromEntries(bindingsOfType<Binding & { value: unknown }>(config, 'text').map(([name, b]) => [name, b.value]));

/** Queue consumers (triggers.queue). */
export const queueConsumers = (config: WorkerConfig): QueueTrigger[] =>
  (config.worker.triggers ?? []).filter((t): t is QueueTrigger => t.type === 'queue');

/** Queue producers (bindings.queue) as { binding, queue } pairs. */
export const queueProducers = (config: WorkerConfig): { binding: string; queue: string }[] =>
  bindingsOfType<Binding & { name: string }>(config, 'queue').map(([name, b]) => ({ binding: name, queue: b.name }));

/** Cron schedules (triggers.scheduled). */
export const crons = (config: WorkerConfig): string[] =>
  (config.worker.triggers ?? []).filter((t) => t.type === 'scheduled').map((t) => t.schedule as string);

/** Custom-domain hostnames (worker.domains). */
export const domains = (config: WorkerConfig): string[] =>
  (config.worker.domains ?? []).map((d) => (typeof d === 'string' ? d : d.hostname));
