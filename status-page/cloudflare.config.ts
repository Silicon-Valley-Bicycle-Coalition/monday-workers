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
					name: "svbc-status-page",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Staff-only: reachable only through the custom domain, which sits behind Cloudflare Access.
					// The Worker verifies the Access JWT itself too. No ACCESS_DEV_BYPASS text binding belongs in this file
					// (or any mode) — it lives only in the git-ignored .dev.vars.
					workersDev: false,
					previewUrls: false,
					// No crons, no secrets, no write switch: it writes nothing anywhere.
					observability: {
						enabled: true,
					},
					domains: [
						"status.bikesiliconvalley.org",
					],
					env: {
						// sync-watchdog's STATE namespace: this Worker only ever reads `snapshot:latest` from it.
						WATCHDOG_STATE: bindings.kv({
							id: "fd4cd11d203d4b7fbdf2dd1bbc0bce4a",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2105",
							simple: {
								limit: 60,
								period: 60,
							},
						}),
					},
				},
			};
		}
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-status-page-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					observability: {
						enabled: true,
					},
					// No ACCESS_DEV_BYPASS here either.
					domains: [
						"status.sandbox.bikesiliconvalley.org",
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						WATCHDOG_STATE: bindings.kv({
							id: "e82a6053131d4fd6a90d7cf7e8c852d6",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2106",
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
