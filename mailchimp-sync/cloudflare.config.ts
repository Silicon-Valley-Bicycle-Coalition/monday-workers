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
					name: "svbc-mailchimp-sync",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Off: the Monday webhooks now use email.bikesiliconvalley.org (issue #379).
					workersDev: false,
					previewUrls: false,
					// Workers Paid (this account's plan) defaults to 30s CPU/request; cap it far lower as a
					// guardrail against a runaway invocation or a surprise bill. See the root README. 1000, not
					// 100: the six-hourly consent sync parses the whole Mailchimp audience (~61k members) and ~25k
					// Monday items per run (decided 2026-11-16; contact-roles and people-reclassification use 1000).
					limits: {
						cpuMs: 1000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					// The stewardship emails' unsubscribe page (src/stewardship/unsubscribe.ts) on its own hostname.
					// It also takes the Monday and Mailchimp webhooks (issue #379). A Custom Domain is exclusive:
					// sandbox mode lists its own hostname so it can never take this one.
					domains: [
						"email.bikesiliconvalley.org",
					],
					triggers: [
						// Once daily, 15:00 UTC = 8am Pacific (PDT) / 7am Pacific (PST) — Campaigns-board
						// reconciliation, see Task 10. Fire hour doesn't affect correctness. Every 6 hours at :05 — the
						// consent column sync and the Mailchimp Profile links (src/consent/run.ts CONSENT_CRON),
						// not hourly: each run costs about 74 of Monday's 10,000 API calls a day (2026-12-22);
						// hourly at :20 — the Journey send log (src/journeyLog/run.ts JOURNEY_LOG_CRON). scheduled()
						// dispatches on the string.
						triggers.scheduled({
							schedule: "0 15 * * *",
						}),
						triggers.scheduled({
							schedule: "5 */6 * * *",
						}),
						triggers.scheduled({
							schedule: "20 * * * *",
						}),
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-outbound-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "mailchimp-sync-outbound",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-inbound-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "mailchimp-sync-inbound",
							retryDelay: 60,
						}),
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-email-events-dlq",
							maxConcurrency: 1,
							// Email Sending's bounce and complaint events for bikesiliconvalley.org, by an event
							// subscription (production only: docs/runbooks/stewardship-emails.md "Bounces"). No producer
							// binding: only Cloudflare writes to it. src/stewardship/bounces.ts.
							maxRetries: 100,
							name: "mailchimp-sync-email-events",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							// GL#37: dead messages stamp their pending row "dead-lettered after retries: …" and log one
							// error — and one Slack alert when SLACK_WEBHOOK_URL is set — per batch
							// (src/consumer/deadLetters.ts) instead of expiring
							// unseen. Two D1 ops per message; retried only when D1 fails, and no further dead-letter
							// queue — after these retries the row simply keeps its last consumer-recorded error.
							// Re-drive: scripts/redrive-dead-lettered.mjs. Retention is a CLI step, not config — see
							// README "Dead letters".
							maxRetries: 2,
							name: "mailchimp-sync-outbound-dlq",
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "mailchimp-sync-inbound-dlq",
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							// Logged and acked (src/index.ts): no D1 row to stamp.
							maxRetries: 2,
							name: "mailchimp-sync-email-events-dlq",
						}),
					],
					env: {
						// Reject Monday deliveries without a verified Authorization JWT (GL#110). Turned on 2026-12-01
						// after every subscription was re-registered as the Staff sync app and a live delivery verified.
						// Restated in sandbox mode.
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-mailchimp-sync",
							id: "af80fc24-f94e-4b6c-a4e1-64e48f0eac05",
						}),
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Secrets (set with `cf workers secrets update <NAME> --worker svbc-mailchimp-sync`, never committed):
						//   MONDAY_API_TOKEN         — deleted 2026-11-19 after the OAuth cutover: Monday access
						//                              comes from the MONDAY_AUTH binding below (monday-auth broker)
						//   MAILCHIMP_API_KEY        — Mailchimp Marketing API key
						//   MONDAY_WEBHOOK_SECRET    — shared secret for the Monday webhook; the route fails closed
						//                              (401s everything) until it's set. Register the webhook as
						//                              https://<worker>/webhooks/monday/donors?secret=<MONDAY_WEBHOOK_SECRET>
						//                              — re-register the subscription if the secret changes.
						//   MAILCHIMP_WEBHOOK_SECRET — shared secret for the Mailchimp audience webhook; same
						//                              fail-closed behavior. Register as
						//                              https://<worker>/webhooks/mailchimp/audience?secret=<MAILCHIMP_WEBHOOK_SECRET>
						//   STEWARDSHIP_UNSUBSCRIBE_SECRET — signs the one-click unsubscribe links in the stewardship
						//                              emails (the member-emails opt-out)
						//   SLACK_WEBHOOK_URL        — OPTIONAL Slack incoming-webhook URL: one alert per dead-letter
						//                              batch (GL#37, src/alert.ts). Unset = log only (Workers Logs).
						// Write-switch flags (see ../scripts/flags.mjs): the shared KV namespace holding
						// `mailchimp-sync:writes` (on | hold | off; missing = off) and `mailchimp-sync:log`. The
						// namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode); every in-scope Worker carries the
						// same two ids, which scripts/check-worker-flags.mjs verifies.
						// Email Service: the stewardship emails (src/stewardship/send.ts). It may send to anyone, but
						// only from stewardship.email.from; the sandbox block below also locks the recipient to one
						// address. config/split.test.ts checks both against the configs.
						EMAIL: bindings.sendEmail({
							allowedSenderAddresses: [
								"membership@bikesiliconvalley.org",
							],
						}),
						OUTBOUND_QUEUE: bindings.queue({
							name: "mailchimp-sync-outbound",
						}),
						INBOUND_QUEUE: bindings.queue({
							name: "mailchimp-sync-inbound",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						// EMPLOYER_ANSWERS: impact-attribution's EmployerAnswers RPC (GitHub #7), which the Employer field
						// on members' Mailchimp profiles is handed to. Off until config employerAnswers is set; removing
						// the binding switches it off too.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution",
							exportName: "EmployerAnswers",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 60/min/IP
						// covers both webhook routes, generous against real volume while blunting a flood against
						// routes that do D1 work before their shared-secret check ever rejects a bogus delivery.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2041",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-mailchimp-sync-sandbox
		// against the CRM Sandbox People board and the *sandbox* Mailchimp audience named in
		// config/sandbox.json (selected by the ENVIRONMENT text binding). Rule: inbound data only, no outbound
		// data — the sandbox may only upsert into the sandbox audience; config/split.test.ts fails if
		// the two configs ever share an audience id. Each mode lists its own bindings, and this one
		// deliberately restates everything. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — `cf workers secrets update <NAME> --worker svbc-mailchimp-sync-sandbox` for
		// MAILCHIMP_API_KEY (may be the same account key), MONDAY_WEBHOOK_SECRET, MAILCHIMP_WEBHOOK_SECRET,
		// and the optional SLACK_WEBHOOK_URL (point it at a sandbox channel, never production's).
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-mailchimp-sync-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Off: no caller uses the sandbox workers.dev address any more (issue #379).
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
					// Never inherit the production custom domain: the sandbox has its own.
					domains: [
						"email.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-outbound-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "mailchimp-sync-outbound-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-inbound-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "mailchimp-sync-inbound-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							deadLetterQueue: "mailchimp-sync-email-events-sandbox-dlq",
							maxConcurrency: 1,
							// Email Sending's bounce and complaint events for bikesiliconvalley.org, by an event
							// subscription (production only, so this one stays empty: docs/runbooks/stewardship-emails.md "Bounces"). No producer
							// binding: only Cloudflare writes to it. src/stewardship/bounces.ts.
							maxRetries: 100,
							name: "mailchimp-sync-email-events-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							// Restated from production (each mode lists its own triggers) — see GL#37 above.
							maxRetries: 2,
							name: "mailchimp-sync-outbound-sandbox-dlq",
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "mailchimp-sync-inbound-sandbox-dlq",
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							// Logged and acked (src/index.ts): no D1 row to stamp.
							maxRetries: 2,
							name: "mailchimp-sync-email-events-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-mailchimp-sync-sandbox",
							id: "12d8cae3-159d-47d0-a6e4-d2deb459a627",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						// Platform-layer lock; the code-layer one is sandboxEmailBinding. Same address as
						// stewardship.email.sandboxSink in config/sandbox.json.
						EMAIL: bindings.sendEmail({
							allowedDestinationAddresses: [
								"sandbox@bikesiliconvalley.org",
							],
							allowedSenderAddresses: [
								"membership@bikesiliconvalley.org",
							],
						}),
						OUTBOUND_QUEUE: bindings.queue({
							name: "mailchimp-sync-outbound-sandbox",
						}),
						INBOUND_QUEUE: bindings.queue({
							name: "mailchimp-sync-inbound-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration, and the sandbox impact-attribution's
						// EmployerAnswers RPC (GitHub #7).
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution-sandbox",
							exportName: "EmployerAnswers",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2042",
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
