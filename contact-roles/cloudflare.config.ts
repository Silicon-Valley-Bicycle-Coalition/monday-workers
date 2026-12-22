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
					name: "svbc-contact-roles",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// cron-only: no public hostname
					workersDev: false,
					previewUrls: false,
					// No HTTP surface (no routes, no ratelimits): the Worker only runs on its cron trigger.
					limits: {
						cpuMs: 1000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					triggers: [
						// Hourly, not every 10 minutes: each run costs 6 of Monday's 10,000 API calls a day
						// (2026-12-22, two boards on), whether or not anything changed.
						triggers.scheduled({
							schedule: "50 * * * *",
						}),
					],
					env: {
						// Write-switch flag (scripts/flags.mjs): every Monday mutation is off unless
						// `contact-roles:writes` is `on`. The namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode);
						// every in-scope Worker carries the same two ids, which scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. No MONDAY_API_TOKEN secret.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` deploys svbc-contact-roles-sandbox. Each mode lists its own
		// bindings, so everything here is deliberately restated: the sandbox shares nothing with
		// production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-contact-roles-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 1000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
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
