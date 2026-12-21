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
					name: "svbc-dashboard-feed",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// One route, token-protected in the Worker (the Google Sheet's Apps Script can't pass Access).
					workersDev: false,
					previewUrls: false,
					// A run reads four whole boards (Donations, Events, Event Registrations, Member Email Results).
					limits: {
						cpuMs: 60000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"dashboard-feed.bikesiliconvalley.org",
					],
					triggers: [
						// Daily at 13:30 UTC (05:30/06:30 Pacific), after the overnight syncs and before the Sheet's
						// morning pull. sync-watchdog reads numbers only, so no names here.
						triggers.scheduled({
							schedule: "30 13 * * *",
						}),
					],
					env: {
						// The latest CSV, written whole by the cron. Operator creates it (README "Provisioning").
						FEED: bindings.kv({
							id: "REPLACE_WITH_KV_NAMESPACE_ID",
						}),
						// Monday access: the monday-auth broker's Read-only app (ReadOnlyToken entrypoint).
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2111",
							simple: {
								limit: 30,
								period: 60,
							},
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` deploys svbc-dashboard-feed-sandbox against the CRM Sandbox
		// boards (config/sandbox.json, selected by the ENVIRONMENT text binding). Inbound data only. Design:
		// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-dashboard-feed-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 60000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"dashboard-feed.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run with `pnpm run dev:sandbox` and /__scheduled. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						FEED: bindings.kv({
							id: "REPLACE_WITH_SANDBOX_KV_NAMESPACE_ID",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2112",
							simple: {
								limit: 30,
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
