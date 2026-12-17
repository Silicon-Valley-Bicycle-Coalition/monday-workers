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
					name: "svbc-zoom-phone-sync",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Zoom posts to /webhooks/zoom. It moves from the workers.dev host to this Custom Domain (issue
					// #379), which is in the bikesiliconvalley.org zone, so the zone's Super Bot Fight Mode skip rule
					// must list /webhooks/zoom before Zoom's endpoint changes.
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with domains set, it would otherwise be turned off.
					workersDev: true,
					previewUrls: false,
					// Raised from 100 for the nightly cron, which normalizes ~8,400 People phones and builds the
					// index batch in one invocation. Still a cap on a runaway request on the public host.
					limits: {
						cpuMs: 1000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"zoom-phone.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Nightly phone index rebuild, rematch and expiry (#53): 10:30 UTC is 02:30/03:30 Pacific.
						triggers.scheduled({
							schedule: "30 10 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "zoom-phone-sync-writes-dlq",
							maxConcurrency: 1,
							// Retries back off by attempt, 1 minute doubling to an hour (retryDelaySeconds in
							// src/flags.ts), so 100 retries ride out about four days of Monday outage or `hold`.
							maxRetries: 100,
							name: "zoom-phone-sync-writes",
							// Floor for a whole-batch redelivery (a throw from queue() carries no delay of its own).
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							// One writer at a time: Monday's per-token complexity budget punishes concurrent writers.
							maxConcurrency: 1,
							maxRetries: 2,
							name: "zoom-phone-sync-writes-dlq",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-zoom-phone-sync",
							// Not created yet: `cf d1 create --name svbc-zoom-phone-sync` before the first deploy (#55), then
							// put its id here. Tests run on a local D1 and don't read it.
							id: "REPLACE_WITH_D1_ID",
						}),
						// Write-switch flags (scripts/flags.mjs): `zoom-phone-sync:writes` in the shared FLAGS namespace
						// (`sandbox-FLAGS` in sandbox mode); scripts/check-worker-flags.mjs checks the ids.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Messages carry the D1 key only, never a number.
						WRITE_QUEUE: bindings.queue({
							name: "zoom-phone-sync-writes",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken): the nightly cron reads
						// People with it and the consumer writes timeline entries and Last Phone Contact.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// A signed delivery skips this (src/rateLimit.ts); it bounds everything else on the public host.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2103",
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
		// `pnpm run deploy:sandbox` deploys svbc-zoom-phone-sync-sandbox, fed by the sandbox's own Zoom
		// S2S app (#50) and writing the CRM Sandbox People board (config/sandbox.json). Nothing here is
		// inherited from production: each mode lists its own bindings. Secret:
		// `cf workers secrets update ZOOM_WEBHOOK_SECRET --worker svbc-zoom-phone-sync-sandbox`.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-zoom-phone-sync-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with domains set, it would otherwise be turned off.
					workersDev: true,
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
					// Each mode lists its own domains: the sandbox must never name production's.
					domains: [
						"zoom-phone.workers.sandbox.bikesiliconvalley.org",
					],
					triggers: [
						// The same nightly run against the CRM Sandbox People board.
						triggers.scheduled({
							schedule: "30 10 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "zoom-phone-sync-writes-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "zoom-phone-sync-writes-sandbox",
							retryDelay: 60,
						}),
						triggers.queue({
							maxBatchSize: 10,
							maxConcurrency: 1,
							maxRetries: 2,
							name: "zoom-phone-sync-writes-sandbox-dlq",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-zoom-phone-sync-sandbox",
							id: "dbdd3941-bdc9-48c9-9649-55de2ebd7452",
						}),
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						WRITE_QUEUE: bindings.queue({
							name: "zoom-phone-sync-writes-sandbox",
						}),
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2104",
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
