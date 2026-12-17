// Static-assets-only Worker: no script, Cloudflare serves _site/ (the Eleventy build) directly.
// Moved from Cloudflare Pages (project svbc-bike-lanes) on the IT Requests item "Cloudflare
// platform adoption backlog", part 2. Build first (`pnpm run build`), then `pnpm run deploy`, which
// runs `cf deploy _site`: this config names no assets directory, so the deploy command does.
import { defineConfig } from "cf/config";

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		// No --mode (cf deploy, cf dev, cf workers types) is production; "test" is Vitest's mode.
		case undefined:
		case "production":
		case "test": {
			return {
				// SVBC Account — forks: replace with your own
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-bike-lanes",
					compatibilityDate: "2026-11-20",
					// Staff-only behind Cloudflare Access (README "Access"). Access covers the custom domain only,
					// so the site must not also answer on *.workers.dev or per-version preview URLs.
					workersDev: false,
					previewUrls: false,
					assets: {
						// Unknown paths get a plain 404. (Pages, with no 404.html, served index.html instead.)
						notFoundHandling: "none",
					},
					domains: [
						"lanes.bikesiliconvalley.org",
					],
				},
			};
		}
		default: {
			throw new Error(`cloudflare.config.ts has no mode "${ctx.mode}". Leave --mode off for production.`);
		}
	}
});
