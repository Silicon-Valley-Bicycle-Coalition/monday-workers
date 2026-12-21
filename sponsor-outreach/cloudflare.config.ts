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
					name: "svbc-sponsor-outreach",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Only the Build list webhook is public, and only on the custom domain.
					workersDev: false,
					previewUrls: false,
					// A Build list reads every Organization's Gift Ledger and both pipeline boards through
					// JSON.parse in one invocation; a CPU-limit kill is uncatchable, so leave room.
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
						"outreach.workers.bikesiliconvalley.org",
					],
					triggers: [
						// One Build list at a time: two presses on the same item never race each other's writes.
						triggers.queue({
							name: "sponsor-outreach-builds",
							deadLetterQueue: "sponsor-outreach-builds-dlq",
							maxBatchSize: 1,
							maxConcurrency: 1,
							maxRetries: 10,
							// Floor for a retry that carries no delay of its own (a throw from queue() itself).
							retryDelay: 60,
						}),
					],
					env: {
						// Write-switch flag (scripts/flags.mjs): Build list writes nothing unless
						// `sponsor-outreach:writes` is `on`. The namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode);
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
						BUILD_QUEUE: bindings.queue({
							name: "sponsor-outreach-builds",
						}),
						// Traffic/cost guardrail — see the root README "Reliability: traffic and cost limits". The only
						// HTTP surface is the Build list webhook.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2117",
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
		// `cf deploy --mode sandbox` deploys svbc-sponsor-outreach-sandbox against the CRM Sandbox boards
		// (config/sandbox.json, selected by the ENVIRONMENT text binding). Everything is restated: the
		// sandbox shares nothing with production.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-sponsor-outreach-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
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
						"outreach.workers.sandbox.bikesiliconvalley.org",
					],
					triggers: [
						triggers.queue({
							name: "sponsor-outreach-builds-sandbox",
							deadLetterQueue: "sponsor-outreach-builds-sandbox-dlq",
							maxBatchSize: 1,
							maxConcurrency: 1,
							maxRetries: 10,
							retryDelay: 60,
						}),
					],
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
						BUILD_QUEUE: bindings.queue({
							name: "sponsor-outreach-builds-sandbox",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2118",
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
