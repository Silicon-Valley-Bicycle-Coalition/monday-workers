// A stand-in for the `cf/config` package, so repo scripts can read every Worker's
// cloudflare.config.ts without installing that Worker's dependencies. The builders in `cf/config`
// only tag their options with a type (bindings.kv({ id }) is { type: "kv", id }), and this does the
// same. scripts/lib/cloudflare-config.test.mjs checks it against the real package when a Worker has
// `cf` installed.
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function builders(valueTypes = []) {
  return new Proxy(
    {},
    {
      get: (_, name) => {
        if (typeof name !== 'string') return undefined;
        const type = kebab(name);
        return valueTypes.includes(name) ? (value) => ({ type, value }) : (options) => ({ type, ...options });
      },
    },
  );
}

export const bindings = builders(['text', 'json']);
export const triggers = builders();
export const exports = builders();
export const defineConfig = (config) => config;
export const defineWorker = (config) => config;
export const defineContainer = (config) => config;
