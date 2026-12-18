#!/usr/bin/env node
// Generates the IT manual's Appendix A: one Markdown page per Worker in .github/workers.json,
// summarising what its cloudflare.config.ts configures in production (no --mode) and the sandbox
// (--mode sandbox), plus any other deployed pair of modes (member-portal's writer and
// writer-sandbox). Generated, never edited by hand, so these facts can't drift from the configs.
//
//   node scripts/manual-reference.mjs                 writes docs/manual/reference/<dir>.md
//   node scripts/manual-reference.mjs --out <dir>     ...somewhere else
//   node scripts/manual-reference.mjs --check         loads every config, writes nothing
//
// Secrets are not in cloudflare.config.ts; each Worker's chapter lists them.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_SCOPE, modePairs, pairLabel } from './check-worker-flags.mjs';
import { CONFIG_FILE, bindingsOfType, configLabel, configModes, loadBuildConfig, loadConfig, triggersOfType } from './lib/cloudflare-config.mjs';

// Unique Worker directories from .github/workers.json, in roster order (member-portal is listed
// twice, once per pair of modes).
export function rosterDirs(workersJson) {
  return [...new Set(workersJson.map((entry) => entry.dir))];
}

const orNull = (value) => (value === undefined ? null : value);
const named = (config, type) => bindingsOfType(config, type);

function domainText(domain) {
  return `${typeof domain === 'string' ? domain : domain.hostname ?? domain.pattern ?? JSON.stringify(domain)} (custom domain)`;
}

// Short, non-secret text bindings worth showing by value; every other one is listed by name.
const SHOWN_VARS = new Set(['ENVIRONMENT']);

// The infrastructure one mode of a cloudflare.config.ts declares. `build` is the Worker's
// wrangler.config.ts settings (the assets directory lives there). Absent fields are [] or null,
// never undefined.
export function summarizeEnv(config, build = null) {
  const worker = config.worker ?? {};
  const assetsBinding = named(config, 'assets')[0]?.[0] ?? null;
  const hasAssets = worker.assets !== undefined || assetsBinding !== null;
  return {
    name: orNull(worker.name),
    main: orNull(worker.entrypoint),
    compatibilityDate: orNull(worker.compatibilityDate),
    cpuMs: orNull(worker.limits?.cpuMs),
    routes: [...(worker.domains ?? []).map(domainText), ...triggersOfType(config, 'fetch').map((t) => t.pattern)],
    workersDev: orNull(worker.workersDev),
    previewUrls: orNull(worker.previewUrls),
    crons: triggersOfType(config, 'scheduled').map((t) => t.schedule),
    producers: named(config, 'queue').map(([binding, q]) => ({ queue: q.name, binding })),
    consumers: triggersOfType(config, 'queue').map((c) => ({
      queue: c.name,
      maxRetries: orNull(c.maxRetries),
      retryDelay: orNull(c.retryDelay),
      maxConcurrency: orNull(c.maxConcurrency),
      maxBatchSize: orNull(c.maxBatchSize),
      dlq: orNull(c.deadLetterQueue),
    })),
    d1: named(config, 'd1').map(([binding, d]) => ({ binding, name: d.name })),
    kv: named(config, 'kv').map(([binding, k]) => ({ binding, id: k.id })),
    r2: named(config, 'r2').map(([binding, r]) => ({ binding, bucket: r.name })),
    services: named(config, 'worker').map(([binding, s]) => ({ binding, service: s.worker, entrypoint: orNull(s.exportName) })),
    workflows: named(config, 'workflow').map(([binding, w]) => ({ binding, name: w.name })),
    analytics: named(config, 'analytics-engine-dataset').map(([binding, a]) => ({ binding, dataset: orNull(a.name) })),
    assets: hasAssets ? { binding: assetsBinding, directory: orNull(build?.assetsDirectory) } : null,
    sendEmail: named(config, 'send-email').map(([name, e]) => ({ name, allowed: e.allowedDestinationAddresses ?? (e.destinationAddress ? [e.destinationAddress] : []) })),
    rateLimits: named(config, 'rate-limit').map(([name, r]) => ({
      name,
      namespaceId: r.namespace,
      limit: orNull(r.simple?.limit),
      period: orNull(r.simple?.period),
    })),
    vars: [...named(config, 'text'), ...named(config, 'json')].map(([k, b]) => (SHOWN_VARS.has(k) && b.type === 'text' ? `${k}=${b.value}` : k)),
    observability: worker.observability?.enabled === true,
  };
}

// Summaries for one Worker directory, one per deployed pair of modes:
// [{ file, modes: { production, sandbox }, production, sandbox|null }]. A mode with no `-sandbox`
// partner (member-portal's local preview) isn't deployed and isn't summarised.
export async function loadWorker(dir, root) {
  const file = join(root, dir, CONFIG_FILE);
  if (!existsSync(file)) return [];
  const modes = configModes(file);
  const build = await loadBuildConfig(join(root, dir));
  const summary = async (mode) => {
    if (!modes.includes(mode)) return null;
    try {
      return summarizeEnv(await loadConfig(file, mode), build);
    } catch (err) {
      throw new Error(`${configLabel(dir, mode)}: ${err.message}`);
    }
  };
  const out = [];
  for (const pair of modePairs(modes)) {
    out.push({ file: pairLabel(dir, pair), modes: pair, production: await summary(pair.production), sandbox: await summary(pair.sandbox) });
  }
  return out;
}

const code = (s) => `\`${s}\``;
const cell = (items) => (items.length ? items.join('<br>') : '—');
const scalar = (v) => (v === null ? '—' : code(v));

// Table rows: [label, (summary) => cell text].
const ROWS = [
  ['Worker name', (s) => scalar(s.name)],
  ['Entry point', (s) => scalar(s.main)],
  ['Compatibility date', (s) => scalar(s.compatibilityDate)],
  ['CPU limit (ms)', (s) => scalar(s.cpuMs)],
  ['Routes', (s) => cell(s.routes.map(code))],
  ['workers.dev / preview URLs', (s) => `${scalar(s.workersDev)} / ${scalar(s.previewUrls)}`],
  ['Cron triggers', (s) => cell(s.crons.map(code))],
  ['Queue producers', (s) => cell(s.producers.map((p) => `${code(p.binding)} → ${code(p.queue)}`))],
  ['Queue consumers', (s) => cell(s.consumers.map((c) => {
    const opts = [
      c.maxRetries !== null && `retries ${c.maxRetries}`,
      c.retryDelay !== null && `delay ${c.retryDelay}s`,
      c.maxConcurrency !== null && `concurrency ${c.maxConcurrency}`,
      c.maxBatchSize !== null && `batch ${c.maxBatchSize}`,
      c.dlq !== null && `DLQ ${code(c.dlq)}`,
    ].filter(Boolean);
    return `${code(c.queue)}${opts.length ? ` (${opts.join(', ')})` : ''}`;
  }))],
  ['D1 databases', (s) => cell(s.d1.map((d) => `${code(d.binding)} → ${code(d.name)}`))],
  ['KV namespaces', (s) => cell(s.kv.map((k) => `${code(k.binding)} → ${code(k.id)}`))],
  ['R2 buckets', (s) => cell(s.r2.map((r) => `${code(r.binding)} → ${code(r.bucket)}`))],
  ['Service bindings', (s) => cell(s.services.map((b) => `${code(b.binding)} → ${code(b.service)}${b.entrypoint ? ` (${code(b.entrypoint)})` : ''}`))],
  ['Workflows', (s) => cell(s.workflows.map((w) => `${code(w.binding)} → ${code(w.name)}`))],
  ['Analytics Engine', (s) => cell(s.analytics.map((a) => `${code(a.binding)}${a.dataset ? ` → ${code(a.dataset)}` : ''}`))],
  ['Static assets', (s) => (s.assets ? `${s.assets.directory === null ? 'yes' : code(s.assets.directory)}${s.assets.binding ? ` (binding ${code(s.assets.binding)})` : ''}` : '—')],
  ['Send email', (s) => cell(s.sendEmail.map((e) => `${code(e.name)}${e.allowed.length ? ` (to ${e.allowed.map(code).join(', ')})` : ''}`))],
  ['Rate limiters', (s) => cell(s.rateLimits.map((r) => `${code(r.name)} ns ${code(r.namespaceId)}${r.limit !== null ? ` (${r.limit}/${r.period}s per key)` : ''}`))],
  ['Text and JSON bindings', (s) => cell(s.vars.map(code))],
  ['Observability', (s) => (s.observability ? 'on' : 'off')],
];

// One Worker's Appendix A page.
export function renderWorker(dir, configs, inScope) {
  const out = [`# ${dir}: infrastructure {#ref-${dir}}`, ''];
  if (configs.length === 0) {
    out.push('Local CLI, no cloudflare.config.ts. It runs on an operator\'s machine; see its chapter.', '');
    return out.join('\n');
  }
  if (inScope) out.push(`Write switch key: ${code(`${dir}:writes`)} (namespace \`FLAGS\` in production, \`sandbox-FLAGS\` in the sandbox).`, '');
  else out.push('No write switch.', '');
  for (const { file, modes, production, sandbox } of configs) {
    const column = (label, mode, fallback) => (mode === fallback ? label : `${label} (${code(`--mode ${mode}`)})`);
    const head = modes ? `| | ${column('Production', modes.production, 'production')} | ${column('Sandbox', modes.sandbox, 'sandbox')} |` : '| | Production | Sandbox |';
    out.push(`## ${code(file)}`, '', head, '|---|---|---|');
    for (const [label, fn] of ROWS) out.push(`| ${label} | ${fn(production)} | ${sandbox ? fn(sandbox) : '—'} |`);
    out.push('');
  }
  return out.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const outIdx = args.indexOf('--out');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : join(root, 'docs/manual/reference');
  const roster = rosterDirs(JSON.parse(readFileSync(join(root, '.github/workers.json'), 'utf8')));
  let failed = false;
  if (!check) mkdirSync(outDir, { recursive: true });
  for (const dir of roster) {
    try {
      const md = renderWorker(dir, await loadWorker(dir, root), IN_SCOPE.includes(dir));
      if (!check) writeFileSync(join(outDir, `${dir}.md`), md);
    } catch (err) {
      console.error(err.message);
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log(check ? `manual-reference: ${roster.length} Workers parse` : `manual-reference: wrote ${roster.length} pages to ${outDir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
