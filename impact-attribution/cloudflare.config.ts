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
					name: "svbc-impact-attribution",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// cron-only: no public hostname
					workersDev: false,
					previewUrls: false,
					// No HTTP surface (no routes, no ratelimits): the Worker only runs on its nightly cron.
					limits: {
						cpuMs: 30000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					triggers: [
						triggers.scheduled({
							schedule: "0 11 * * *",
						}),
					],
					env: {
						// Match history (every Matching Donation ever seen, bootstrapped once from the import's
						// artifacts) and the proposals ledger. Created 2026-11-16 with `pnpm exec wrangler d1 create svbc-impact-attribution`
						// (README "Operator setup"); a new one would be `cf d1 create`.
						DB: bindings.d1({
							name: "svbc-impact-attribution",
							id: "1df5c5c8-8804-4b85-90dc-09360a5f2aa5",
						}),
						// Write-switch flag (scripts/flags.mjs): every Monday mutation is off unless
						// `impact-attribution:writes` is `on`. The namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode);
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-impact-attribution-sandbox. Each
		// mode lists its own bindings, and this one deliberately restates everything: the sandbox shares
		// nothing with production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-impact-attribution-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 30000,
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
						DB: bindings.d1({
							name: "svbc-impact-attribution-sandbox",
							id: "75b7115a-abe0-4bd4-904e-7ca255694906",
						}),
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
