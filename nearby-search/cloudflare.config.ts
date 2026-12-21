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
					name: "svbc-nearby-search",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// served on a custom domain behind one Access application, never workers.dev
					workersDev: false,
					previewUrls: false,
					// Searches run a turf buffer/point-in-polygon pass over a few tens of thousands of contacts.
					limits: {
						cpuMs: 2000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"nearby.bikesiliconvalley.org",
					],
					triggers: [
						// Hourly (minute 17 to stay off the top of the hour): geocodes People/Organizations that have an
						// address but no Lat/Lng yet, a bounded batch per run.
						triggers.scheduled({
							schedule: "17 * * * *",
						}),
						triggers.queue({
							deadLetterQueue: "nearby-search-writes-dlq",
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 100,
							name: "nearby-search-writes",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "nearby-search-writes-dlq",
						}),
					],
					env: {
						// Provisioned 2026-12-01: `wrangler d1 create svbc-nearby-search`, `wrangler queues create
						// nearby-search-writes` and `nearby-search-writes-dlq`, `wrangler d1 migrations apply svbc-nearby-search --remote`.
						DB: bindings.d1({
							name: "svbc-nearby-search",
							id: "bddef184-3e3d-4e0d-a959-4fc9a3cd17e6",
						}),
						// Write-switch flags (scripts/flags.mjs): every Monday write is gated on `nearby-search:writes`.
						// The namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode); every in-scope Worker carries the
						// same two ids, which scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Confirming a search enqueues one message per match; the consumer writes the results-board rows
						// and the Nearby connect column. Same outage-tolerant retry policy as every queue Worker (root
						// CLAUDE.md): maxRetries 100 on the main queue, retention set by scripts/flags.mjs.
						WRITES: bindings.queue({
							name: "nearby-search-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns the
						// OAuth token and its refresh — this Worker writes. Design:
						// docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2095",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-nearby-search-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding). Inbound
		// data only: this Worker emits nothing outside Monday; the OSM lookups send an address or street
		// name, never a contact. Same convention as member-portal — see
		// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-nearby-search-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// served on a custom domain behind one Access application, never workers.dev
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 2000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"nearby.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "nearby-search-writes-sandbox-dlq",
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 100,
							name: "nearby-search-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "nearby-search-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-nearby-search-sandbox",
							id: "128cf99f-03d0-4b80-b229-4e2a09fd7629",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						WRITES: bindings.queue({
							name: "nearby-search-writes-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2096",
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
