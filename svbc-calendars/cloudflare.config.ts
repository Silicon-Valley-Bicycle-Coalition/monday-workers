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
					name: "svbc-calendars",
					compatibilityDate: "2026-08-27",
					entrypoint: "src/index.ts",
					// Public-facing — serve only on the custom domains, not *.workers.dev or preview URLs.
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
						"events.bikesiliconvalley.org",
						"committees.bikesiliconvalley.org",
					],
					triggers: [
						// Daily at 13:00 UTC (5am/6am Pacific depending on DST), matching committee-calendars' prior schedule.
						triggers.scheduled({
							schedule: "0 13 * * *",
						}),
					],
					env: {
						// The Eventbrite private token and Slack webhook are secrets, NOT in this file:
						//   pnpm exec cf workers secrets update EVENTBRITE_TOKEN --worker svbc-calendars
						//   pnpm exec cf workers secrets update SLACK_WEBHOOK_URL --worker svbc-calendars
						//   pnpm exec cf workers secrets update LEGISTAR_TOKENS --worker svbc-calendars
						//     (optional; JSON {"<client>":"<token>"}, README Setup step 5)
						EVENTBRITE_ORG_ID: bindings.text("9974694499"),
						// /events, /widget — 15 min, unchanged from events-widgets
						CACHE_TTL: bindings.text("900"),
						// /calendars/*.ics, /calendars — 24h, "nothing needs to be real-time"
						CALENDAR_CACHE_TTL: bindings.text("86400"),
						// bump to start a fresh cache key space (2: the listing picks up vta-bpac)
						CACHE_VERSION: bindings.text("2"),
						// Deliberately empty: Cloudflare injects a Web Analytics beacon at the edge on both custom
						// domains, and a token here would load a second one (README Deploy step 2, GitHub #47).
						// src/widget.ts and src/listing.ts emit the beacon only when this is non-empty.
						CF_WEB_ANALYTICS_TOKEN: bindings.text(""),
						CALENDAR_ANALYTICS: bindings.analyticsEngineDataset({
							name: "svbc_calendars",
						}),
						CALENDAR_KV: bindings.kv({
							// Provisioned 2026-09-23 (David, against the real SVBC account).
							id: "0fcbba8d6fbf464a8429149b65ffd989",
						}),
						// Traffic/cost guardrails — see README "Reliability: traffic and cost limits". 120/min/IP is
						// generous for a real visitor loading the widget/listing repeatedly, while blunting a bot
						// crawl or scraped-link flood against a Worker with no secret or auth of its own to gate abuse.
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2061",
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
		// Unlike every other Worker's sandbox mode, this one has nothing to do with the CRM-migration
		// "inbound only, no outbound data" convention (docs/superpowers/specs/2026-09-18-sandbox-
		// environment-design.md explicitly lists svbc-calendars as out of scope there — no donor data,
		// not migration-related). This is a plain staging tier: a place to deploy and exercise changes
		// before they hit the real public domains, with its own KV/Analytics so test traffic can't
		// corrupt the real cache or skew real Web Analytics numbers. `cf deploy --mode sandbox`
		// deploys svbc-calendars-sandbox.
		//
		// No staging subdomain exists for bikesiliconvalley.org, so this serves on its default
		// workers.dev URL rather than a custom domain.
		//
		// Secrets aren't in this file — set the sandbox copies separately:
		//   pnpm exec cf workers secrets update EVENTBRITE_TOKEN --worker svbc-calendars-sandbox
		//     (same real token; public event data, no sensitivity)
		//   pnpm exec cf workers secrets update SLACK_WEBHOOK_URL --worker svbc-calendars-sandbox
		//     (optional — sendFailureAlert no-ops without it, so leaving it unset means test-triggered
		//     failures don't page the real ops channel)
		//   pnpm exec cf workers secrets update LEGISTAR_TOKENS --worker svbc-calendars-sandbox
		//     (optional, same as production)
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-calendars-sandbox",
					compatibilityDate: "2026-08-27",
					entrypoint: "src/index.ts",
					// Off: no caller uses the sandbox workers.dev address any more (issue #379).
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
					// Each mode lists its own domains, and this one must only ever name the sandbox's own.
					// History: under Wrangler, env.sandbox INHERITED the top-level `routes` (the real custom
					// domains) unless overridden. The first sandbox deploy, without the override,
					// silently reassigned events.bikesiliconvalley.org and committees.bikesiliconvalley.org
					// away from the production Worker and onto the untested sandbox Worker. Never remove it,
					// and never list a production hostname here. The sandbox's own Custom Domain (issue #379):
					domains: [
						"calendars.workers.sandbox.bikesiliconvalley.org",
					],
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						EVENTBRITE_ORG_ID: bindings.text("9974694499"),
						CACHE_TTL: bindings.text("900"),
						CALENDAR_CACHE_TTL: bindings.text("86400"),
						CACHE_VERSION: bindings.text("2"),
						// Left empty, same as production — sandbox traffic shouldn't count toward the real
						// site's Web Analytics numbers at all.
						CF_WEB_ANALYTICS_TOKEN: bindings.text(""),
						CALENDAR_ANALYTICS: bindings.analyticsEngineDataset({
							name: "svbc_calendars_sandbox",
						}),
						CALENDAR_KV: bindings.kv({
							// Created via `wrangler kv namespace create CALENDAR_KV --env sandbox` (before the move to cf) — separate from
							// production's so sandbox cache/last-known-good writes never collide with the real site.
							id: "92501769bf324c409dfdbba8f47b44bf",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2062",
							simple: {
								limit: 120,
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
