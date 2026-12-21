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
					name: "svbc-report-digests",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with domains set, it would otherwise be turned off.
					workersDev: true,
					previewUrls: false,
					// The largest digest (the fiscal year by gift size) pages one fiscal year of Donations, a few
					// thousand items, through JSON.parse. Still far under Workers Paid's 30 s default.
					limits: {
						cpuMs: 500,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					domains: [
						"digests.workers.bikesiliconvalley.org",
					],
					triggers: [
						// Hourly; src/schedule.ts sends each digest when the Pacific hour and day match its schedule in
						// config, so daylight saving needs no second cron. A missed hour is not caught up — rerun a
						// digest with POST /digests/run.
						triggers.scheduled({
							schedule: "0 * * * *",
						}),
					],
					env: {
						// Write-switch flags (scripts/flags.mjs): every digest send is gated on `report-digests:writes`.
						// The namespace is `FLAGS` (`sandbox-FLAGS` in sandbox mode); every in-scope Worker carries the
						// same two ids, which scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Reuses mail.bikesiliconvalley.org, already onboarded to Cloudflare Email Sending for
						// member-portal — no new domain onboarding needed for this Worker.
						// No allowed_destination_addresses here: recipients are Monday user ids resolved at send time, so
						// listing them would put staff addresses in this public repo. Instead src/run.ts drops any address
						// outside config `recipientDomains` (GL#70).
						EMAIL: bindings.sendEmail({}),
						// Monday access: the monday-auth broker's Read-only app (ReadOnlyToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits". The only
						// HTTP surface is the authenticated POST /digests/run operator route.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2091",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-report-digests-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding).
		// Rule: inbound data only, no outbound data — the EMAIL binding below may only deliver to the
		// one sink address, enforced by Cloudflare (E_RECIPIENT_NOT_ALLOWED otherwise); the code layer
		// in src/email/sandboxBinding.ts rewrites recipients to the same address. Same convention as
		// member-portal — see docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copies with
		// `cf workers secrets update <NAME> --worker svbc-report-digests-sandbox` (DIGESTS_SECRET). Monday access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN
		// secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-report-digests-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// with domains set, it would otherwise be turned off.
					workersDev: true,
					previewUrls: false,
					limits: {
						cpuMs: 500,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					// Each mode lists its own domains: the sandbox must not take production's Custom Domain.
					domains: [
						"digests.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// Must equal EMAIL's allowedDestinationAddresses[0] below — config/split.test.ts checks.
						SANDBOX_EMAIL_SINK: bindings.text("sandbox@bikesiliconvalley.org"),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						EMAIL: bindings.sendEmail({
							allowedDestinationAddresses: [
								"sandbox@bikesiliconvalley.org",
							],
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2092",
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
