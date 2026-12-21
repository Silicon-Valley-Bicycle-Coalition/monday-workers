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
					name: "svbc-benevity-import",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// set explicitly, not left to the default for a Worker with domains.
					workersDev: true,
					previewUrls: false,
					// Workers Paid (this account's plan) defaults to 30s CPU/request; cap it far lower as a
					// guardrail against a runaway invocation or a surprise bill. See the root README.
					limits: {
						cpuMs: 100,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"benevity.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Daily raw_row retention purge — window set by benevityImport.rawRowRetentionDays / unresolvedRowRetentionDays —
						// then, while writes are `on`, the dead-letter worklist sweep (GL#60).
						triggers.scheduled({
							schedule: "15 9 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "benevity-import-writes-dlq",
							maxConcurrency: 1,
							// Retries back off 1 minute doubling to an hour (retryDelaySeconds in src/flags.ts), so
							// 100 retries ride out about four days of Monday outage (or a write-switch `hold` the
							// queue pause missed) before dead-lettering.
							maxRetries: 100,
							name: "benevity-import-writes",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							// Single consumer at a time — Monday's per-token complexity budget punishes
							// concurrent writers during a backlog drain (same reasoning as funraise-sync).
							maxConcurrency: 1,
							// GL#60: a dead message marks its row needs-review ("dead-lettered after retries: …") and
							// raises a Benevity Uploads worklist item for it, which a staff Retry re-queues
							// (src/consumer/deadLetters.ts) — instead of expiring unseen. Retried only when D1 fails,
							// with no further dead-letter queue. The worklist post is skipped unless writes are `on`
							// and never retried here; the daily cron's sweep posts any that are missing.
							maxRetries: 2,
							name: "benevity-import-writes-dlq",
						}),
					],
					env: {
						// Reject Monday deliveries without a verified Authorization JWT (GL#110). Turned on 2026-12-01
						// after every subscription was re-registered as the Staff sync app and a live delivery verified.
						// Restated in sandbox mode.
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-benevity-import",
							id: "0f52790b-9707-4160-9cbf-54e8a560198e",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "benevity-import-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 60/min/IP is
						// generous against real Benevity volume (occasional CSV-triggered uploads) while blunting a
						// flood against the webhook route, which does D1 work before the shared-secret check ever
						// rejects a bogus delivery.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2001",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-benevity-import-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding).
		// This Worker writes only to Monday, so the split exists so sandbox and production can coexist.
		// Each mode lists its own bindings, so everything here is deliberately restated.
		// Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — `cf workers secrets update <NAME> --worker svbc-benevity-import-sandbox`
		// for BENEVITY_WEBHOOK_SECRET.
		// Monday access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-benevity-import-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// set explicitly, not left to the default for a Worker with domains.
					workersDev: true,
					previewUrls: false,
					limits: {
						cpuMs: 100,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"benevity.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "benevity-import-writes-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "benevity-import-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "benevity-import-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-benevity-import-sandbox",
							// Created 2026-09-19 on the SVBC account (wrangler d1 create svbc-benevity-import-sandbox); forks: create your own
							id: "e71ba272-31f4-41d1-ae35-6a5c8a108631",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "benevity-import-writes-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2002",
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
