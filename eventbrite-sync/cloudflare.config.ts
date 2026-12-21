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
					name: "svbc-eventbrite-sync",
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
						"eventbrite.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Hourly for the ended-event sweep (src/endedEvents/sweep.ts). The daily missed-order check
						// (src/missedOrders/check.ts) shares it: the hour it runs at is decided in code (isCheckHour).
						triggers.scheduled({
							schedule: "0 * * * *",
						}),
						triggers.queue({
							deadLetterQueue: "eventbrite-sync-writes-dlq",
							maxConcurrency: 1,
							// The consumer backs each retry off by attempt — 1 minute doubling to an hour
							// (retryDelaySeconds in src/flags.ts) — so 100 retries ride out about four days of
							// Monday outage (or a write-switch `hold` the queue pause missed) before dead-lettering.
							maxRetries: 100,
							name: "eventbrite-sync-writes",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							// Single consumer at a time — Monday's per-token complexity budget punishes
							// concurrent writers during a backlog drain (the backfill script is one).
							maxConcurrency: 1,
							// Dead messages stamp their orders row "dead-lettered after retries: …" and log one
							// error per batch (src/consumer/processDeadLetters.ts) instead of expiring unseen. No
							// further dead-letter queue. Re-drive: scripts/backfill-orders.mjs for the affected event.
							maxRetries: 2,
							name: "eventbrite-sync-writes-dlq",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-eventbrite-sync",
							// Created 2026-11-02 on the SVBC account (README "Deploy"); forks: create your own.
							id: "212c9b84-a5b7-4b01-a9f2-0558b0d54849",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// the sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "eventbrite-sync-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						// EMPLOYER_ANSWERS: impact-attribution's EmployerAnswers RPC (GL#127), which employer answers are
						// handed to. Removing the binding switches the hand-over off, like employerAnswers.enabled false
						// (spec "The binding is optional", docs/superpowers/specs/2026-11-17-eventbrite-employer-answers-design.md).
						// NEWSLETTER: mailchimp-sync's PreferenceSync RPC, which a registrant's newsletter opt-in is
						// handed to (README "Newsletter opt-in"). It sets the address to pending, so Mailchimp's confirm
						// email decides. Removing the binding switches it off, like newsletterOptIn.enabled false.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution",
							exportName: "EmployerAnswers",
						}),
						NEWSLETTER: bindings.worker({
							worker: "svbc-mailchimp-sync",
							exportName: "PreferenceSync",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits". 60/min/IP
						// is generous against real Eventbrite volume (tens of orders a day at a Summit peak) while
						// blunting a flood against the webhook route. The shared-secret check runs first in the route
						// (before any D1 or queue work), so the limiter bounds invocation count and cost.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2071",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-eventbrite-sync-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding).
		// Each mode lists its own bindings, so everything here is deliberately restated: the sandbox shares
		// nothing with production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copies with `cf workers secrets update <NAME> --worker svbc-eventbrite-sync-sandbox`
		// (EVENTBRITE_PRIVATE_TOKEN, EVENTBRITE_WEBHOOK_SECRET). Monday access comes from the MONDAY_AUTH
		// binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-eventbrite-sync-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// set explicitly, since a custom domain could otherwise turn it off.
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
						"eventbrite.workers.sandbox.bikesiliconvalley.org",
					],
					// Triggers are not inheritable either.
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "eventbrite-sync-writes-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "eventbrite-sync-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "eventbrite-sync-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-eventbrite-sync-sandbox",
							id: "b105e491-c9ef-49c4-ae0b-fe846214aa2f",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "eventbrite-sync-writes-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration, and the sandbox impact-attribution's
						// EmployerAnswers RPC (GL#127), which employer answers are handed to.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						EMPLOYER_ANSWERS: bindings.worker({
							worker: "svbc-impact-attribution-sandbox",
							exportName: "EmployerAnswers",
						}),
						// The sandbox mailchimp-sync (the "SVBC Sandbox" audience), for newsletter opt-ins.
						NEWSLETTER: bindings.worker({
							worker: "svbc-mailchimp-sync-sandbox",
							exportName: "PreferenceSync",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2072",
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
