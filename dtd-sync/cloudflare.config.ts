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
					name: "svbc-dtd-sync",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// The one HTTP surface is POST /webhooks/monday/dtd-export (Monday's webhook, JWT-verified), on the
					// Custom Domain only, like the other production Workers since issue #379: the production broker's
					// WEBHOOK_URL_PREFIXES lists Custom Domains only. The sandbox mode stays on workers.dev.
					workersDev: false,
					previewUrls: false,
					// The daily run walks Donations and People; CPU time excludes DTD/Monday/D1 I/O wait. Keep in
					// step with the sandbox mode below.
					limits: {
						cpuMs: 30000,
					},
					// No DTD API calls and no DTD secret: staff upload DTD's export to the DTD Sync board by hand
					// each week and the queue consumer applies it. Observability stays at logs + Issues.
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"dtd.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Hourly at :15 runs pairing; 10:00 UTC daily refreshes the Matching
						// Gift Program summary; Mondays 15:00 UTC create the week's item on the DTD Sync board asking for DTD's export.
						triggers.scheduled({
							schedule: "15 * * * *",
						}),
						triggers.scheduled({
							schedule: "0 10 * * *",
						}),
						triggers.scheduled({
							schedule: "0 15 * * 2",
						}),
						triggers.queue({
							deadLetterQueue: "dtd-sync-exports-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "dtd-sync-exports",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "dtd-sync-exports-dlq",
						}),
					],
					env: {
						// Reject Monday deliveries without a verified Authorization JWT. Restated in the sandbox mode. The
						// signing secret is the Staff sync app's: `cf workers secrets update MONDAY_SIGNING_SECRET --worker svbc-dtd-sync`
						// (and `--worker svbc-dtd-sync-sandbox`).
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-dtd-sync",
							id: "85837229-98c6-46c2-ab09-775e0ae3ab56",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// the sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// The weekly export file: the webhook enqueues, the consumer reads it and sets the item's status.
						// Retries back off 1 minute doubling to an hour (retryDelaySeconds in src/flags.ts), so 100
						// retries ride out about four days of Monday outage (or a write-switch `hold`) before the DLQ,
						// whose consumer only logs (src/consumer/deadLetters.ts). `retry_delay` is the floor for a whole
						// batch redelivered after a throw from queue() itself.
						EXPORT_QUEUE: bindings.queue({
							name: "dtd-sync-exports",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Blanket per-IP limit, checked before any routing (src/rateLimit.ts). The namespace must be
						// unique across every Worker's config (scripts/check-rate-limit-namespaces.mjs).
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2107",
							simple: {
								limit: 60,
								period: 60,
							},
						}),
					},
				},
			};
		}
		// No send_email binding in production: the post-gift matching email (src/jobs/prompt.ts) is off
		// (config/svbc.json outreach is null), and an unused binding that could write to any address is
		// a capability with no job (2026-11-25 security review). Turning outreach on means adding
		// `EMAIL: bindings.sendEmail({})` back here in the same change; config/split.test.ts holds
		// the two together. Without it the prompt logs "no EMAIL binding" and skips.
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` deploys svbc-dtd-sync-sandbox against the CRM Sandbox boards
		// (config/sandbox.json, selected by the ENVIRONMENT text binding). Each mode lists its own
		// bindings, so everything here is deliberately restated: the sandbox shares nothing with production. DTD has no
		// sandbox, so config/sandbox.json's push.allowEmails is the guard against reaching real donors.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-dtd-sync-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until the sandbox webhook is remade at the Custom Domain (issue #379).
					workersDev: true,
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
					// The sandbox's own Custom Domain (issue #379); never list production's here.
					domains: [
						"dtd.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "dtd-sync-exports-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "dtd-sync-exports-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "dtd-sync-exports-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						// Must equal allowed_destination_addresses[0] below — config/split.test.ts checks.
						SANDBOX_EMAIL_SINK: bindings.text("sandbox@bikesiliconvalley.org"),
						DB: bindings.d1({
							name: "svbc-dtd-sync-sandbox",
							id: "f5d5fad2-fa10-43f7-8b1e-9bcd269a2a66",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						EMAIL: bindings.sendEmail({
							allowedDestinationAddresses: [
								"sandbox@bikesiliconvalley.org",
							],
						}),
						EXPORT_QUEUE: bindings.queue({
							name: "dtd-sync-exports-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2108",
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
