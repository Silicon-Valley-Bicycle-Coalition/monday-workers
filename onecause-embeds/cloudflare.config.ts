// Static-assets-only Worker: no script, Cloudflare serves public/ directly (wrangler.config.ts
// names the folder). Two pages that the OneCause event site (Connect Silicon Valley, March 26,
// 2027) shows in iframes from its Story Editor, which takes iframes but no custom code or CSS:
// countdown.html and tabs.html.
import { defineConfig } from "cf/config";

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		// No --mode (cf deploy, cf dev) is production.
		// Production is not deployed yet: .github/workers.json gives this Worker no `production`
		// entry, so CI never deploys it. Its hostname is chosen; sync-watchdog lists it as pending.
		case undefined:
		case "production": {
			return {
				// SVBC Account — forks: replace with your own
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-onecause-embeds",
					compatibilityDate: "2026-11-20",
					workersDev: false,
					previewUrls: false,
					assets: {
						notFoundHandling: "none",
					},
					domains: [
						"onecause.embeds.bikesiliconvalley.org",
					],
				},
			};
		}
		// The draft, and for now the only deploy. Public event pages with no data. The OneCause
		// Story Editor iframes load it from its Custom Domain, so workers.dev is off.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-onecause-embeds-sandbox",
					compatibilityDate: "2026-11-20",
					workersDev: false,
					previewUrls: false,
					assets: {
						notFoundHandling: "none",
					},
					// Never list a production hostname here. sync-watchdog checks this hostname
					// (config/svbc.json, domains).
					domains: [
						"onecause.embeds.sandbox.bikesiliconvalley.org",
					],
				},
			};
		}
		default: {
			throw new Error(`cloudflare.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox.`);
		}
	}
});
