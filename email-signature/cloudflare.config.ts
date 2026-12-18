// A Hono Worker in front of the static page: every request, assets included, passes the Cloudflare
// Access check (src/index.ts). The staff page that builds Gmail signatures (#317) and its admin
// editor; README.md for the rest.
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
					name: "svbc-email-signature",
					compatibilityDate: "2026-12-08",
					entrypoint: "src/index.ts",
					// Staff-only behind Cloudflare Access (README "Access"). Access covers the custom domain only,
					// so the page must not also answer on *.workers.dev or per-version preview URLs.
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
						notFoundHandling: "none",
						runWorkerFirst: true,
					},
					domains: [
						"signature.bikesiliconvalley.org",
					],
					env: {
						// Placeholder id until the operator creates the database (README Provisioning).
						DB: bindings.d1({
							name: "svbc-email-signature",
							id: "8b647ee7-05a1-476a-bc3a-e197e8f37f10",
						}),
						IMAGES: bindings.r2({
							name: "svbc-email-images",
						}),
						// Traffic/cost guardrails — see the root README "Reliability: traffic and cost limits".
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2109",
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
		// `cf deploy --mode sandbox` deploys svbc-email-signature-sandbox (config/sandbox.json,
		// selected by the ENVIRONMENT text binding). Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-email-signature-sandbox",
					compatibilityDate: "2026-12-08",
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
						notFoundHandling: "none",
						runWorkerFirst: true,
					},
					domains: [
						"signature.sandbox.bikesiliconvalley.org",
					],
					env: {
						ENVIRONMENT: bindings.text("sandbox"),
						DB: bindings.d1({
							name: "svbc-email-signature-sandbox",
							id: "58657530-92d3-40a5-9c83-d30ba42a58e8",
						}),
						IMAGES: bindings.r2({
							name: "svbc-email-images-sandbox",
						}),
						REQUEST_RATE_LIMITER: bindings.rateLimit({
							namespace: "2110",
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
