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
					name: "svbc-quickbooks-sync",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Production is not deployed: it waits on Deanna's sign-off (README, "Status"). No public
					// workers.dev hostname if it is deployed by mistake; the sandbox turns it back on below.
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
					triggers: [
						// Secrets (set with `cf workers secrets update <NAME> --worker <name>`, never committed):
						//   MONDAY_API_TOKEN          — deleted 2026-11-19 after the OAuth cutover: Monday access
						//                               comes from the MONDAY_AUTH binding below (monday-auth broker)
						//   QB_CLIENT_ID              — QuickBooks OAuth2 app client id
						//   QB_CLIENT_SECRET          — QuickBooks OAuth2 app client secret
						//   QB_WEBHOOK_VERIFIER_TOKEN — QuickBooks webhook verifier token (HMAC signature check)
						//   QB_TOKEN_ENCRYPTION_KEY   — AES-256-GCM key for the OAuth pair in D1: `openssl rand -base64 32`.
						//                               Without it the consumer refuses to touch QuickBooks; set it before
						//                               the first deploy that carries it. See README "OAuth tokens".
						//   MONDAY_WEBHOOK_SECRET     — shared secret for the Monday webhook; the route fails closed
						//                               (401s everything) until it's set. The Monday webhook
						//                               subscription URL must include it: register the webhook as
						//                               https://<worker>/webhooks/monday?secret=<MONDAY_WEBHOOK_SECRET>
						//                               — re-register the subscription if the secret changes.
						// Daily PII retention purge (src/db/retention.ts); the windows are quickbooksSync.payloadRetentionDays
						// and unresolvedRetentionDays in config. Runs in every write mode.
						triggers.scheduled({
							schedule: "30 9 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "quickbooks-sync-writes-dlq",
							maxConcurrency: 1,
							// Retries back off 1 minute doubling to an hour (retryDelaySeconds in src/flags.ts) — so
							// 100 retries ride out about four days of Monday or QuickBooks outage (or a write-switch
							// `hold` the queue pause missed) before the DLQ.
							maxRetries: 100,
							name: "quickbooks-sync-writes",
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
							// GL#33: dead messages stamp their qb_events / monday_events row "dead-lettered after
							// retries: …" and log one error per batch (src/consumer/processDeadLetters.ts) instead of
							// expiring unseen. Two D1 ops per message; no further dead-letter queue.
							maxRetries: 2,
							name: "quickbooks-sync-writes-dlq",
						}),
					],
					env: {
						// Reject Monday deliveries without a verified Authorization JWT (GL#110). Turned on 2026-12-01
						// after every subscription was re-registered as the Staff sync app and a live delivery verified.
						// Restated in sandbox mode.
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-quickbooks-sync",
							id: "51d31f9e-fee9-45ef-b90b-164f29ede5a4",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						SYNC_QUEUE: bindings.queue({
							name: "quickbooks-sync-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 60/min/IP
						// covers both webhook routes, generous against real volume while blunting a flood against
						// routes that do D1 work before their signature/secret check ever rejects a bogus request.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2051",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-quickbooks-sync-sandbox
		// against Intuit's *sandbox* host (config/sandbox.json quickbooks.apiBaseUrl, selected by the
		// ENVIRONMENT text binding) with the sandbox app's development keys. Rule: inbound data only, no
		// outbound data — a sandbox deploy can only create Customers in the sandbox company, and
		// config/split.test.ts fails if the two configs ever share the host. Each mode lists all its own
		// bindings, so everything here is deliberately restated.
		// Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — `cf workers secrets update <NAME> --worker svbc-quickbooks-sync-sandbox` for
		// QB_CLIENT_ID and QB_CLIENT_SECRET (the sandbox app's *development* keys — production keys
		// are refused by the sandbox host), QB_WEBHOOK_VERIFIER_TOKEN, QB_TOKEN_ENCRYPTION_KEY (its own
		// key, never production's), MONDAY_WEBHOOK_SECRET. Monday
		// access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-quickbooks-sync-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Monday and QuickBooks webhooks reach the sandbox at its workers.dev hostname until they move
					// to this Custom Domain (issue #379). Production's routes stay unset while it is not deployed.
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with a domain set, the default would otherwise turn it off.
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
						"quickbooks.workers.sandbox.bikesiliconvalley.org",
					],
					// Same purge as production (the split test asserts they match).
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "quickbooks-sync-writes-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "quickbooks-sync-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "quickbooks-sync-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-quickbooks-sync-sandbox",
							id: "4f814e75-a35d-4b29-9370-e215fb5315bb",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						SYNC_QUEUE: bindings.queue({
							name: "quickbooks-sync-writes-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2052",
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
