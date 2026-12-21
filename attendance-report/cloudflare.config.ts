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
					name: "svbc-attendance-report",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Staff-only: reachable only through the custom domain, which sits behind Cloudflare Access.
					// The Worker verifies the Access JWT itself too. No ACCESS_DEV_BYPASS binding belongs in this file
					// (in any mode) — it lives only in the git-ignored .dev.vars.
					workersDev: false,
					previewUrls: false,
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
						"attendance.bikesiliconvalley.org",
					],
					env: {
						// Monday access: the monday-auth broker's Read-only app. This Worker never writes Monday and
						// stores nothing: each Count reads the boards live.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2113",
							simple: {
								limit: 60,
								period: 60,
							},
						}),
						ASSETS: bindings.assets(),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` deploys svbc-attendance-report-sandbox against the CRM
		// Sandbox boards (config/sandbox.json, selected by the ENVIRONMENT text binding). Design:
		// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-attendance-report-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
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
						"attendance.sandbox.bikesiliconvalley.org",
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2114",
							simple: {
								limit: 60,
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
