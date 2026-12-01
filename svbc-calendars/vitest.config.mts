import { createRequire } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, defineProject } from "vitest/config";

const requireFromIcs = createRequire(createRequire(import.meta.url).resolve("ics"));

export default defineConfig(
  defineProject({
    // The `ics` npm package (used by src/ics.ts, Task 6) depends on yup, nanoid, and runes2,
    // each shipped as dual CJS/ESM packages. @cloudflare/vitest-plugin's module-fallback
    // resolver disables CJS/ESM interop for modules reached via CJS requires, which breaks when
    // it resolves their ESM builds instead of CJS:
    //  - yup has no "exports" map, just "main"/"module" fields; forcing `mainFields: ['main']`
    //    makes it resolve yup's real CJS entry, which requires property-expr without interop.
    //  - nanoid and runes2 both declare an "exports" map, which takes precedence over mainFields;
    //    aliasing them straight to their real CJS entry points sidesteps that. They're resolved
    //    from ics's own location (with `require`, so the "require" export condition picks the
    //    .cjs entry): pnpm doesn't hoist a dependency's dependencies to the top of node_modules.
    resolve: {
      mainFields: ["main"],
      alias: {
        nanoid: requireFromIcs.resolve("nanoid"),
        runes2: requireFromIcs.resolve("runes2"),
      },
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
      }),
    ],
  })
);
