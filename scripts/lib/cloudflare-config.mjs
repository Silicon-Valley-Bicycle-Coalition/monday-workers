// Loads a Worker's cloudflare.config.ts for one mode, the way `cf` would, so repo checks and
// operator scripts read the same config `cf deploy` deploys. Node strips the TypeScript types
// (22.18+); `cf/config` resolves to scripts/lib/cf-config-shim.mjs, so no install is needed.
// wrangler.config.ts (the Wrangler bundler's settings, which cf uses to build) loads the same way,
// with `wrangler/experimental-config`'s defineWranglerConfig as the identity.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_FILE = 'cloudflare.config.ts';
export const BUILD_CONFIG_FILE = 'wrangler.config.ts';

const shim = new URL('./cf-config-shim.mjs', import.meta.url).href;
const wranglerShim = `data:text/javascript,${encodeURIComponent('export const defineWranglerConfig = (config) => config;')}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cf/config') return { url: shim, shortCircuit: true };
    if (specifier === 'wrangler/experimental-config') return { url: wranglerShim, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  // A Worker whose package.json has no "type": "module" would otherwise make Node guess the
  // format and print a MODULE_TYPELESS_PACKAGE_JSON warning on every run.
  load(url, context, nextLoad) {
    if (url.endsWith(`/${CONFIG_FILE}`) || url.endsWith(`/${BUILD_CONFIG_FILE}`)) return nextLoad(url, { ...context, format: 'module-typescript' });
    return nextLoad(url, context);
  },
});

/** Worker directories (relative to root) that have a cloudflare.config.ts, sorted. */
export function configDirs(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    .filter((d) => fs.existsSync(path.join(root, d.name, CONFIG_FILE)))
    .map((d) => d.name)
    .sort();
}

/**
 * The modes a cloudflare.config.ts handles, read from its `case "<mode>":` labels. "test" (Vitest's
 * mode) is left out: it is production under another name.
 */
export function configModes(file) {
  const text = fs.readFileSync(file, 'utf8');
  const modes = [...text.matchAll(/^\s*case "([^"]+)":/gm)].map((m) => m[1]).filter((m) => m !== 'test');
  return modes.length ? [...new Set(modes)] : ['production'];
}

/**
 * Evaluates a cloudflare.config.ts for `mode` (undefined or "production" for production).
 * Returns the config object: { accountId, worker: { name, env, triggers, domains, ... } }.
 */
export async function loadConfig(file, mode) {
  const mod = await import(pathToFileURL(path.resolve(file)).href);
  const def = mod.default;
  const ctx = { mode: mode === 'production' ? undefined : mode, isPreview: false };
  return typeof def === 'function' ? await def(ctx) : def;
}

/** A Worker's wrangler.config.ts settings (e.g. { uploadSourceMaps, assetsDirectory }), or null without one. */
export async function loadBuildConfig(dir) {
  const file = path.join(dir, BUILD_CONFIG_FILE);
  if (!fs.existsSync(file)) return null;
  const def = (await import(pathToFileURL(path.resolve(file)).href)).default;
  return typeof def === 'function' ? await def({ mode: undefined }) : def;
}

/** Bindings of one type from a loaded config's worker.env, as [name, binding] pairs. */
export function bindingsOfType(config, type) {
  return Object.entries(config.worker?.env ?? {}).filter(([, b]) => b?.type === type);
}

/** Triggers of one type from a loaded config's worker.triggers. */
export function triggersOfType(config, type) {
  return (config.worker?.triggers ?? []).filter((t) => t?.type === type);
}

/** "member-portal/cloudflare.config.ts" or "member-portal/cloudflare.config.ts --mode writer": where a config came from. */
export function configLabel(dir, mode) {
  return `${dir}/${CONFIG_FILE}${mode === 'production' ? '' : ` --mode ${mode}`}`;
}

/**
 * Every mode of every Worker's cloudflare.config.ts under root: { [dir]: { [mode]: config } },
 * dirs sorted, modes in the order the file handles them. A config that throws names its file.
 */
export async function loadAllConfigs(root) {
  const all = {};
  for (const dir of configDirs(root)) {
    const file = path.join(root, dir, CONFIG_FILE);
    all[dir] = {};
    for (const mode of configModes(file)) {
      try {
        all[dir][mode] = await loadConfig(file, mode);
      } catch (err) {
        throw new Error(`${configLabel(dir, mode)}: ${err.message}`);
      }
    }
  }
  return all;
}
