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
					name: "svbc-sync-watchdog",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Cron only: no HTTP surface, so no workers.dev URL.
					workersDev: false,
					previewUrls: false,
					// Secrets: CLOUDFLARE_API_TOKEN (Account Analytics Read + Queues Read + Workers Scripts Read,
					// and Workers Routes Read on the zone), SLACK_WEBHOOK_URL
					// (the private staff channel), DONATION_FORM_TOKEN (the "Enter a gift" form's token, from its
					// share link; kept out of this public repo), SLACK_BILLING_WEBHOOK_URL (optional:
					// #staff-tech-help, for the mailchimp: billing alerts).
					limits: {
						cpuMs: 1000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					triggers: [
						triggers.scheduled({
							schedule: "40 * * * *",
						}),
					],
					env: {
						// Reads (never writes) each Worker's `<worker>:writes` switch. No write switch of its own: it
						// writes nothing to Monday, only to Slack. Design:
						// docs/superpowers/specs/2026-11-17-sync-failure-alerting-design.md.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Per-subject alert state (src/state.ts): the sync-watchdog-state namespace.
						STATE: bindings.kv({
							id: "fd4cd11d203d4b7fbdf2dd1bbc0bce4a",
						}),
						// Mailchimp usage (src/mailchimp.ts): mailchimp-sync's read-only UsageReport entrypoint, so the
						// Mailchimp key stays in that Worker. mailchimp-sync deploys first (.github/workers.json order).
						// The "Enter a gift" form check (src/forms.ts): monday-auth's read-only app.
						MAILCHIMP_USAGE: bindings.worker({
							worker: "svbc-mailchimp-sync",
							exportName: "UsageReport",
						}),
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
					},
				},
			};
		}
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-sync-watchdog-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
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
					// Sandbox crons disabled to save cost; run handlers manually when testing. 
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						STATE: bindings.kv({
							id: "e82a6053131d4fd6a90d7cf7e8c852d6",
						}),
						// Bound but unused: config/sandbox.json has no `mailchimp` block.
						MAILCHIMP_USAGE: bindings.worker({
							worker: "svbc-mailchimp-sync-sandbox",
							exportName: "UsageReport",
						}),
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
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
