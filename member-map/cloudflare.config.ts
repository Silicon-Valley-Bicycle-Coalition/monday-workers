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
					name: "svbc-member-map",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Staff-only: reachable only through the custom domain, which sits behind Cloudflare Access.
					// The Worker verifies the Access JWT itself too. No ACCESS_DEV_BYPASS binding belongs in this file
					// (in any mode) — it lives only in the git-ignored .dev.vars.
					workersDev: false,
					previewUrls: false,
					// The weekly snapshot reads every member and scores census tracts in one invocation.
					limits: {
						cpuMs: 300000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					// The Worker runs first so every asset request passes the Access check too.
					assets: {
						runWorkerFirst: true,
					},
					domains: [
						"map.bikesiliconvalley.org",
					],
					triggers: [
						// Mondays 13:00 UTC. Cloudflare counts weekdays from 1 = Sunday, so Monday is 2 (not MON: sync-watchdog reads numbers only).
						triggers.scheduled({
							schedule: "0 13 * * 2",
						}),
						triggers.queue({
							maxBatchSize: 1,
							maxRetries: 0,
							name: "svbc-member-map-refresh",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-member-map",
							id: "fb237d4e-5214-45ce-a982-a639863814d4",
						}),
						SNAPSHOTS: bindings.r2({
							name: "svbc-member-map",
						}),
						// POST /api/refresh enqueues; this Worker's queue() runs the refresh (a queue consumer gets 15
						// minutes, an HTTP waitUntil about 30 s). One refresh per batch, and no retries: a failed
						// refresh waits for the next click or the weekly cron. Operator creates it (README Provisioning).
						REFRESH_QUEUE: bindings.queue({
							name: "svbc-member-map-refresh",
						}),
						// Monday access: the monday-auth broker's Read-only app (ReadOnlyToken entrypoint). This Worker
						// only reads Monday; the geocoded Lat/Lng cache lives in D1, not on the boards.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2093",
							simple: {
								limit: 120,
								period: 60,
							},
						}),
						ASSETS: bindings.assets(),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-member-map-sandbox against the
		// CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding). Inbound data only. Design:
		// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-member-map-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 300000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					assets: {
						runWorkerFirst: true,
					},
					domains: [
						"map.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							maxBatchSize: 1,
							maxRetries: 0,
							name: "svbc-member-map-refresh-sandbox",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-member-map-sandbox",
							id: "fc87c3f0-e2b3-47dd-8b8d-7397a5021141",
						}),
						SNAPSHOTS: bindings.r2({
							name: "svbc-member-map-sandbox",
						}),
						REFRESH_QUEUE: bindings.queue({
							name: "svbc-member-map-refresh-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2094",
							simple: {
								limit: 120,
								period: 60,
							},
						}),
						ASSETS: bindings.assets(),
					},
				},
			};
		}
		default: {
			throw new Error(`cloudflare.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox.`);
		}
	}
});
