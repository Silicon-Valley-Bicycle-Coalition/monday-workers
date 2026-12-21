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
					name: "svbc-people-reclassification",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Off: every production caller now uses the Custom Domain (issue #379).
					workersDev: false,
					previewUrls: false,
					// Above the repo's usual 100 ms: a quarterly pass pages ~25k items (both People boards, Event
					// Registrations, Volunteers) through JSON.parse in one invocation, and a CPU-limit kill is
					// uncatchable (the monday-backup finding, issue GL#29). Still 30x under Workers Paid's 30 s default.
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
						"reclassify.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Daily at 10:00 UTC (02:00/03:00 Pacific); src/duties.ts decides whether today owes a pass —
						// the first of a quarter month, the live board over its trigger percentage, or unfinished work.
						triggers.scheduled({
							schedule: "0 10 * * *",
						}),
					],
					env: {
						// Reject promote-webhook deliveries that lack Monday's signed JWT (issue #3, src/mondayJwt.ts).
						// Needs the MONDAY_SIGNING_SECRET secret (the Staff sync app's Signing Secret) in this
						// environment: with the switch on and the secret unset or empty, every delivery gets a 401.
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-people-reclassification",
							// svbc-people-reclassification, created 2026-11-03
							id: "adfe95a6-039c-4492-aae4-bf597a40194e",
						}),
						// Write-switch flags (scripts/flags.mjs). Every Monday mutation (moves, the IT Requests alert) is
						// off unless `people-reclassification:writes` is `on`. The namespace is `FLAGS` (`sandbox-FLAGS`
						// in sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits". The only
						// HTTP surface is the authenticated /reclassify/* operator routes and the promote webhook, so
						// 60/min/IP covers everything.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2081",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-people-reclassification-
		// sandbox against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text
		// binding). Each mode lists all its own bindings, so everything here is deliberately restated:
		// the sandbox shares nothing with production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copies with `cf workers secrets update <NAME> --worker
		// svbc-people-reclassification-sandbox` (RECLASSIFY_SECRET, PROMOTE_WEBHOOK_SECRET, MONDAY_SIGNING_SECRET). Monday access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN
		// secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-people-reclassification-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with a domain set, the default would otherwise turn it off.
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
					domains: [
						"reclassify.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						MONDAY_WEBHOOK_JWT_REQUIRED: bindings.text("true"),
						DB: bindings.d1({
							name: "svbc-people-reclassification-sandbox",
							// svbc-people-reclassification-sandbox, created 2026-11-02
							id: "6a6f6e19-f663-4d35-90ce-122a18a86543",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2082",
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
