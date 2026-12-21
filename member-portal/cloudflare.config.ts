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
					name: "svbc-member-portal",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Login portal — serve only on the custom domain, never *.workers.dev or preview URLs.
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
						"member.bikesiliconvalley.org",
					],
					triggers: [
						// Daily run: change_requests/card_tokens retention purges, plus the automatic January
						// letter-email check (runLetterCron — a no-op unless the Letter Settings board arms it;
						// see README v2.3).
						triggers.scheduled({
							schedule: "0 9 * * *",
						}),
						triggers.queue({
							deadLetterQueue: "member-portal-letter-emails-dlq",
							maxConcurrency: 1,
							// Only the letter-emails consumer lives here. The change-requests consumer moved to
							// member-portal-writer (the writer mode below): this Worker is read-only on Monday.
							// Same reasoning as the change-requests consumer above.
							maxRetries: 100,
							name: "member-portal-letter-emails",
							// Floor for a retry that carries no delay of its own: a throw from queue() itself (a missing
							// secret, a config error, a CPU kill) redelivers the whole batch, and without this it would do
							// so at once and spend all 100 retries in minutes. Per-message retry({ delaySeconds }) overrides it.
							retryDelay: 60,
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-member-portal",
							id: "de5bdf9d-d1fd-4f8c-aeb5-d49df43a6c41",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Requires `wrangler email sending enable mail.bikesiliconvalley.org` (DEPLOY.md Phase 3) before
						// first deploy — the "from" domain must be onboarded to Cloudflare Email Sending.
						EMAIL: bindings.sendEmail({}),
						CHANGE_QUEUE: bindings.queue({
							name: "member-portal-change-requests",
						}),
						LETTER_SEND_QUEUE: bindings.queue({
							name: "member-portal-letter-emails",
						}),
						// Monday access: the monday-auth broker's PortalToken entrypoint (read-only scope), so this
						// Worker can read boards but never write them; change requests are written by
						// member-portal-writer with SyncToken. src/monday/graphql.ts tokenProviderFor prefers this
						// binding over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						// MEMBER_EMAILS: mailchimp-sync's MemberEmails entrypoint. It reaches one setting only: a
						// person's Member Emails Off (the welcome and renewal emails), for the email-settings link in
						// those emails and the switch on the Profile tab (src/emailSettings/). Deploy mailchimp-sync
						// first: a Worker can't bind an entrypoint that isn't deployed yet.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "PortalToken",
						}),
						MEMBER_EMAILS: bindings.worker({
							worker: "svbc-mailchimp-sync",
							exportName: "MemberEmails",
						}),
						LOGIN_RATE_LIMITER: bindings.rateLimit({
							namespace: "1001",
							simple: {
								limit: 10,
								period: 60,
							},
						}),
						// Blanket per-IP guard covering every route (including /webhooks/monday/letters, which had
						// no limit before this) — see README "Reliability: traffic and cost limits". Coarser than,
						// and in addition to, LOGIN_RATE_LIMITER above.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "1003",
							simple: {
								limit: 120,
								period: 60,
							},
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-member-portal-sandbox
		// against the CRM Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT var).
		// Rule: inbound data only, no outbound data — the EMAIL binding below may only deliver to the
		// one sink address, enforced by Cloudflare (E_RECIPIENT_NOT_ALLOWED otherwise); the code
		// layer in src/email/sandboxBinding.ts rewrites recipients to the same address. Everything
		// here is restated (each mode lists its own bindings), deliberately: the sandbox shares nothing
		// with production. Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — set the sandbox copy with `cf workers secrets update LETTER_WEBHOOK_SECRET
		// --worker svbc-member-portal-sandbox`. Monday access comes from the MONDAY_AUTH binding, not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-member-portal-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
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
						"member.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					triggers: [
						triggers.queue({
							deadLetterQueue: "member-portal-letter-emails-sandbox-dlq",
							maxConcurrency: 1,
							// Letter-emails only; the change-requests consumer is member-portal-writer-sandbox.
							maxRetries: 100,
							name: "member-portal-letter-emails-sandbox",
							retryDelay: 60,
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// Must equal allowed_destination_addresses[0] below — config/split.test.ts checks.
						SANDBOX_EMAIL_SINK: bindings.text("sandbox@bikesiliconvalley.org"),
						DB: bindings.d1({
							name: "svbc-member-portal-sandbox",
							id: "490a0d98-e168-46eb-a4ee-ef28ecf92043",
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
						CHANGE_QUEUE: bindings.queue({
							name: "member-portal-change-requests-sandbox",
						}),
						LETTER_SEND_QUEUE: bindings.queue({
							name: "member-portal-letter-emails-sandbox",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "PortalToken",
						}),
						MEMBER_EMAILS: bindings.worker({
							worker: "svbc-mailchimp-sync-sandbox",
							exportName: "MemberEmails",
						}),
						LOGIN_RATE_LIMITER: bindings.rateLimit({
							namespace: "1002",
							simple: {
								limit: 10,
								period: 60,
							},
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "1004",
							simple: {
								limit: 120,
								period: 60,
							},
						}),
					},
				},
			};
		}
		case "writer": {
			return {
				// SVBC Account — forks: replace with your own
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					// member-portal-writer: the change-requests queue consumer, split out of the portal so the
					// portal can be read-only on Monday (its broker binding is PortalToken). This Worker holds the
					// write credential (SyncToken) and serves no traffic — no routes, no workers.dev. Deploy:
					// `pnpm run deploy:writer` / `deploy:writer:sandbox`, AFTER the portal: Queues allows one
					// consumer Worker per queue, so the old portal consumer must be gone before this one attaches
					// (change requests wait in the queue meanwhile; see DEPLOY.md). Source: src/writer.ts.
					name: "svbc-member-portal-writer",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/writer.ts",
					workersDev: false,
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
					triggers: [
						triggers.queue({
							deadLetterQueue: "member-portal-change-requests-dlq",
							maxConcurrency: 1,
							// Single consumer at a time — Monday's per-token complexity budget punishes
							// concurrent writers during a backlog drain.
							maxRetries: 100,
							name: "member-portal-change-requests",
						}),
					],
					env: {
						// The portal's database. Migrations are applied through the portal's production and sandbox
						// modes only (the portal owns the schema; DEPLOY.md), never through a writer mode.
						DB: bindings.d1({
							name: "svbc-member-portal",
							id: "de5bdf9d-d1fd-4f8c-aeb5-d49df43a6c41",
						}),
						// The write-switch flags: same namespace as every in-scope Worker (scripts/flags.mjs); the
						// writer reads the portal's `member-portal` keys, so one switch governs both.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Monday access: the monday-auth broker's SyncToken entrypoint (write scope).
						// src/monday/graphql.ts tokenProviderFor prefers this binding over a MONDAY_API_TOKEN secret.
						// MAILCHIMP_PREFS: mailchimp-sync's PreferenceSync entrypoint, which sets a member's email
						// preference in Mailchimp (src/changeRequests/applyPreference.ts). Deploy mailchimp-sync first.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "SyncToken",
						}),
						MAILCHIMP_PREFS: bindings.worker({
							worker: "svbc-mailchimp-sync",
							exportName: "PreferenceSync",
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode writer-sandbox` (pnpm run deploy:writer:sandbox) deploys
		// svbc-member-portal-writer-sandbox. Its bindings are restated, mirroring the portal's sandbox
		// mode. ENVIRONMENT selects config/sandbox.json.
		case "writer-sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-member-portal-writer-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/writer.ts",
					workersDev: false,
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
					triggers: [
						triggers.queue({
							deadLetterQueue: "member-portal-change-requests-sandbox-dlq",
							maxConcurrency: 1,
							maxRetries: 100,
							name: "member-portal-change-requests-sandbox",
						}),
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-member-portal-sandbox",
							id: "490a0d98-e168-46eb-a4ee-ef28ecf92043",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration, and the sandbox mailchimp-sync (its
						// own "SVBC Sandbox" audience).
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "SyncToken",
						}),
						MAILCHIMP_PREFS: bindings.worker({
							worker: "svbc-mailchimp-sync-sandbox",
							exportName: "PreferenceSync",
						}),
					},
				},
			};
		}
		case "local": {
			return {
				worker: {
					// Local-preview-only config — see README's "Local preview with dummy data" section and
					// src/index.local.ts. Never used for a real deploy (there is no `deploy:local` script).
					name: "svbc-member-portal-local",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.local.ts",
					workersDev: true,
					triggers: [
						triggers.queue({
							maxConcurrency: 1,
							maxRetries: 1,
							name: "member-portal-change-requests-local",
						}),
						triggers.queue({
							maxConcurrency: 1,
							maxRetries: 1,
							name: "member-portal-letter-emails-local",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-member-portal-local",
							// Arbitrary — the local D1 simulation never contacts Cloudflare, so this
							// is any UUID (cf d1 commands take IDs, not names); pnpm run predev:local uses it.
							id: "00000000-0000-4000-8000-00000000d1d1",
						}),
						// Simulated locally by cf dev; no `cf queues create` needed for local-only queues.
						CHANGE_QUEUE: bindings.queue({
							name: "member-portal-change-requests-local",
						}),
						LETTER_SEND_QUEUE: bindings.queue({
							name: "member-portal-letter-emails-local",
						}),
					},
				},
			};
		}
		default: {
			throw new Error(`cloudflare.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox or writer or writer-sandbox or local.`);
		}
	}
});
