import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		// No --mode (cf deploy, cf dev, cf workers types) is production; "test" is Vitest's mode.
		case undefined:
		case "production":
		case "test": {
			return {
				// SVBC account — forks: replace with your own
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-monday-auth",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// The broker's /oauth/* routes are reached by a human in a browser (consent) and by Monday's
					// redirect, so it needs a public URL. Consumer Workers call it over service bindings instead.
					// The callback URL comes from the request, so each hostname needs its own redirect URL in each
					// Monday app. workers.dev is off: every production app's redirect URL now uses the Custom
					// Domain (issue #379).
					workersDev: false,
					previewUrls: false,
					// Workers Paid (this account's plan) defaults to 30s CPU/request; cap it far lower as a
					// guardrail against a runaway invocation or a surprise bill (GL#117). The broker's work is I/O
					// (D1, auth.monday.com) plus a SHA-256 or AES-GCM call, so 100 ms is ample.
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
						"auth.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Proactive refresh, so a token never has to be refreshed on a consumer's request path.
						triggers.scheduled({
							schedule: "*/30 * * * *",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("production"),
						PROBE_ENABLED: bindings.text("false"),
						// /oauth/webhooks (GL#110): off like the probe; turn on for one deploy (an uncommitted edit here) while
						// re-registering. A created webhook may only point under one of these prefixes, all
						// Custom Domains now that every subscription has moved off workers.dev (issue #379).
						WEBHOOKS_ENABLED: bindings.text("false"),
						WEBHOOK_URL_PREFIXES: bindings.text("https://rollups.workers.bikesiliconvalley.org/webhooks/monday/,https://reclassify.workers.bikesiliconvalley.org/webhooks/monday/,https://email.bikesiliconvalley.org/webhooks/monday/,https://benevity.workers.bikesiliconvalley.org/webhooks/monday/,https://dtd.workers.bikesiliconvalley.org/webhooks/monday/"),
						// The SVBC Integration user (created 2026-10-30); consent by anyone else is refused.
						EXPECTED_USER_ID: bindings.text("120827741"),
						MONDAY_SUBDOMAIN: bindings.text("bikesiliconvalley"),
						DB: bindings.d1({
							name: "svbc-monday-auth",
							id: "bafa2bf8-25b7-4bcb-8631-a946e6fe7d94",
						}),
						// Attempt limiter for POST /oauth/* (keyed on CF-Connecting-IP), so START_KEY can't be guessed online (GL#104).
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2101",
							simple: {
								limit: 10,
								period: 60,
							},
						}),
					},
				},
			};
		}
		// Secrets (`cf workers secrets update NAME --worker <this mode's Worker>`, per mode): the three
		// apps' client id/secret pairs, START_KEY (at least 32 characters), TOKEN_ENC_KEY (AES-256-GCM key for the token columns in D1:
		// `openssl rand -base64 32`; set it BEFORE deploying a build that reads it) and optionally
		// SLACK_WEBHOOK_URL. See README.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-monday-auth-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Sandbox keeps workers.dev on for now; production's is off (issue #379).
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
					// Explicit, never inherited: the sandbox must not take production's Custom Domain.
					domains: [
						"auth.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// Off by default, like production; turn it on only while verifying (README "Measuring ... probe").
						PROBE_ENABLED: bindings.text("false"),
						WEBHOOKS_ENABLED: bindings.text("false"),
						WEBHOOK_URL_PREFIXES: bindings.text("https://rollups.workers.sandbox.bikesiliconvalley.org/webhooks/monday/,https://reclassify.workers.sandbox.bikesiliconvalley.org/webhooks/monday/,https://email.sandbox.bikesiliconvalley.org/webhooks/monday/,https://benevity.workers.sandbox.bikesiliconvalley.org/webhooks/monday/,https://svbc-donation-rollups-sandbox.svbc-account.workers.dev/webhooks/monday/,https://svbc-people-reclassification-sandbox.svbc-account.workers.dev/webhooks/monday/,https://svbc-mailchimp-sync-sandbox.svbc-account.workers.dev/webhooks/monday/,https://svbc-benevity-import-sandbox.svbc-account.workers.dev/webhooks/monday/,https://dtd.workers.sandbox.bikesiliconvalley.org/webhooks/monday/,https://svbc-dtd-sync-sandbox.svbc-account.workers.dev/webhooks/monday/"),
						// SVBC Sandbox Integration (sandbox-integration@, signs in with SSO)
						EXPECTED_USER_ID: bindings.text("124303047"),
						MONDAY_SUBDOMAIN: bindings.text("bikesiliconvalley"),
						DB: bindings.d1({
							name: "svbc-monday-auth-sandbox",
							id: "810908bd-9f8e-4a19-baf9-ff7d373f962d",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2102",
							simple: {
								limit: 10,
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
