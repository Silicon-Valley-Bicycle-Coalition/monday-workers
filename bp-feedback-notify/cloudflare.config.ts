import { bindings, defineConfig } from "cf/config";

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
					name: "svbc-bp-feedback-notify",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// set explicitly, not left to the default for a Worker with domains.
					workersDev: true,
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
						"bp-feedback.workers.bikesiliconvalley.org",
					],
					env: {
						// Per-item resend guard (GL#105, src/sendGuard.ts). SVBC's database was created 2026-11-14; a fork
						// creates its own with `cf d1 create --name svbc-bp-feedback-notify` and pastes the id here. Apply
						// migrations/ with `cf d1 migrations apply <database id>` before the
						// first deploy: until the table exists every send fails closed with a 503.
						DB: bindings.d1({
							name: "svbc-bp-feedback-notify",
							id: "ee63819e-d723-447b-9987-48632f26eceb",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Reuses mail.bikesiliconvalley.org, already onboarded to Cloudflare Email Sending for
						// member-portal — no new domain onboarding needed for this Worker.
						EMAIL: bindings.sendEmail({}),
						// Monday access: the monday-auth broker's Staff sync app (SyncToken entrypoint), which owns
						// the OAuth token and its refresh. src/mondayApi.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 60/min/IP is
						// generous against real volume (staff-triggered bike-valet feedback requests) while blunting a
						// flood against a route that does email-sending work before the shared-secret check ever
						// rejects a bogus request.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2011",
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
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-bp-feedback-notify-sandbox.
		// Rule: inbound data only, no outbound data — the EMAIL binding below may only deliver to the
		// one sink address, enforced by Cloudflare (E_RECIPIENT_NOT_ALLOWED otherwise); the code layer
		// in src/email/sandboxBinding.ts rewrites recipients to the same address. Same convention as
		// member-portal — see its cloudflare.config.ts and
		// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copy with
		// `cf workers secrets update WEBHOOK_SECRET --worker svbc-bp-feedback-notify-sandbox`.
		// Monday access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-bp-feedback-notify-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// workers.dev stays on until every caller has moved to the Custom Domain (issue #379):
					// set explicitly, not left to the default for a Worker with domains.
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
					// Explicit, so the sandbox never inherits production's route.
					domains: [
						"bp-feedback.workers.sandbox.bikesiliconvalley.org",
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// Must equal allowedDestinationAddresses[0] below — config/split.test.ts checks.
						SANDBOX_EMAIL_SINK: bindings.text("sandbox@bikesiliconvalley.org"),
						// The sandbox resend-guard database (same setup as production's, with --mode sandbox).
						DB: bindings.d1({
							name: "svbc-bp-feedback-notify-sandbox",
							id: "6d57074a-7bbc-4b25-9499-879a48c4c69f",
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
						// The sandbox broker, consented as Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2012",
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
