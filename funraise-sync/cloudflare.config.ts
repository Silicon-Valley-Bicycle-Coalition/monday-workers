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
					name: "svbc-funraise-sync",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Off: every production caller now uses the Custom Domain (issue #379).
					workersDev: false,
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
						"funraise.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Two jobs, dispatched by src/scheduled.ts on controller.cron — keep these in step with
						// POLL_CRON and PURGE_CRON there:
						//   "0 * * * *"  hourly Recurring Gifts ← Funraise subscriptions poll (spec 2026-09-18)
						//   "0 9 * * *"  daily raw_payload retention purge — window set by
						//                funraiseSync.rawPayloadRetentionDays in the selected config
						//                (config/svbc.json in production, config/sandbox.json in the sandbox)
						triggers.scheduled({
							schedule: "0 * * * *",
						}),
						triggers.scheduled({
							schedule: "0 9 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "funraise-sync-writes-dlq",
							maxConcurrency: 1,
							// The consumer backs each retry off by attempt — 1 minute doubling to an hour
							// (retryDelaySeconds in src/flags.ts) — so 100 retries ride out about four days of
							// Monday outage (or a write-switch `hold` the queue pause missed) before dead-lettering.
							maxRetries: 100,
							name: "funraise-sync-writes",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							// Single consumer at a time — Monday's per-token complexity budget punishes
							// concurrent writers during a backlog drain.
							maxConcurrency: 1,
							// GL#25: dead messages stamp their events row "dead-lettered after retries: …" and log one
							// error per batch (src/consumer/processDeadLetters.ts) instead of expiring unseen. Two D1
							// ops per message; no further dead-letter queue. Re-drive: scripts/redrive-failed.mjs.
							maxRetries: 2,
							name: "funraise-sync-writes-dlq",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-funraise-sync",
							// Created 2026-09-18 on the SVBC account (wrangler d1 create svbc-funraise-sync); forks: create your own
							id: "526c360c-0aa9-476d-af51-3de46b5e2f0b",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "funraise-sync-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						// EMPLOYER_ANSWERS: impact-attribution's EmployerAnswers RPC (GitHub #6), which the matching-gift
						// company on a one-time gift is handed to. Off until config employerAnswers.enabled is true;
						// removing the binding switches it off too.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution",
							exportName: "EmployerAnswers",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 60/min/IP is
						// generous against real Funraise volume (a few hundred transactions a month) while blunting a
						// flood against the webhook route. The shared-secret check runs first in the route (before any
						// D1 or queue work), so the limiter bounds invocation count and cost, not bogus D1 writes.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2031",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-funraise-sync-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding).
		// Each mode lists its own bindings, so everything here is deliberately restated: the sandbox shares
		// nothing with production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copies with
		// `cf workers secrets update <NAME> --worker svbc-funraise-sync-sandbox`
		// (FUNRAISE_WEBHOOK_SECRET, FUNRAISE_API_KEY for the subscriptions poll). Monday access comes
		// from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-funraise-sync-sandbox",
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
						"funraise.workers.sandbox.bikesiliconvalley.org",
					],
					// Same two jobs as production (the split test asserts they match).
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "funraise-sync-writes-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "funraise-sync-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "funraise-sync-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-funraise-sync-sandbox",
							// Created 2026-09-19 on the SVBC account (wrangler d1 create svbc-funraise-sync-sandbox)
							id: "2a4c4171-740b-4d09-a118-2ce055749d71",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "funraise-sync-writes-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration, and the sandbox impact-attribution's
						// EmployerAnswers RPC (GitHub #6).
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution-sandbox",
							exportName: "EmployerAnswers",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2032",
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
