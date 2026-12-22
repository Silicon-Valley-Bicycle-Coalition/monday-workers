import { bindings, defineConfig, triggers } from "cf/config";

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
					name: "svbc-tracker-list",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					// A scan fetches up to config/site.json maxPages (40) pages, six at a time.
					limits: {
						cpuMs: 10000,
					},
					observability: {
						enabled: true,
					},
					triggers: [
						// Exact paths only, so the Squarespace shell page at /privacy/trackers-shell (config/site.json
						// shellPath) and the rest of the site never reach this Worker. See README "Going live".
						triggers.fetch({
							pattern: "bikesiliconvalley.org/privacy/trackers",
							zone: "bikesiliconvalley.org",
						}),
						triggers.fetch({
							pattern: "bikesiliconvalley.org/privacy/trackers.json",
							zone: "bikesiliconvalley.org",
						}),
						// Mondays 14:00 UTC (06:00/07:00 Pacific); Cloudflare counts 1 = Sunday, so 2 = Monday.
						triggers.scheduled({
							schedule: "0 14 * * 2",
						}),
					],
					env: {
						// `report:latest` (the last scan) and `scan:lock`. KV namespace tracker-list-reports.
						REPORTS: bindings.kv({
							id: "8776aaaf305942e99a64439d629755a0",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2115",
							simple: {
								limit: 60,
								period: 60,
							},
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// svbc-tracker-list-sandbox scans the live public site (read-only GETs) and serves the list on
		// its own sandbox hostname. It never routes on bikesiliconvalley.org itself.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-tracker-list-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 10000,
					},
					observability: {
						enabled: true,
					},
					domains: [
						"trackers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; the first visit to an empty list starts a scan. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						REPORTS: bindings.kv({
							id: "c709416346c24f1f8df44b2aeb415054",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2116",
							simple: {
								limit: 60,
								period: 60,
							},
						}),
					},
				},
			};
		}
		default: {
			throw new Error(`cloudflare.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox.`);
		}
	}
});
