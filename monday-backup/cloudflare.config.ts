import { bindings, defineConfig, exports, triggers } from "cf/config";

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
					name: "svbc-monday-backup",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					// Cron-only — no routes, and workers_dev/preview_urls stay false. Nothing about a backup
					// Worker should be reachable from the Internet; it only makes outbound calls.
					workersDev: false,
					previewUrls: false,
					// The fleet-wide 100ms cost cap (root README "Reliability: traffic and cost limits") does NOT
					// fit this Worker — issue GL#29. A full-account snapshot parses and re-serializes megabytes of
					// Monday JSON and RS256-signs a Google JWT; at 100ms the runtime kills the invocation, which is
					// not a catchable exception (no D1 finish row, no alert). 300,000ms (5 min) is the maximum
					// `cpu_ms` accepts, and these limits also apply to the Workflow's steps, which have no wall-time
					// cap. Subrequests: every Monday page, Drive upload chunk and D1 call counts; a full run makes
					// roughly 3,000, and 50,000 leaves ample headroom over the 10,000 Paid default. Requires Workers
					// Paid — Free caps crons at 10ms CPU / 50 subrequests, which no real snapshot fits in.
					limits: {
						cpuMs: 300000,
						subrequests: 50000,
					},
					observability: {
						enabled: true,
						issues: {
							enabled: true,
						},
					},
					triggers: [
						// Daily at 09:00 UTC (1am/2am Pacific depending on DST) — after Monday's own nightly
						// processing settles, well before SVBC staff start their day. Adjust if a different
						// time is preferred once this is actually scheduled.
						// This only starts the Workflow. Second entry: the hourly staleness watchdog (src/watchdog.ts,
						// issue GL#29) — alerts when a run died mid-flight (row stuck 'running' > 12h) or no complete
						// snapshot landed in 36h.
						// Keep in sync with BACKUP_CRON / WATCHDOG_CRON in src/index.ts (index.test.ts checks).
						triggers.scheduled({
							schedule: "0 9 * * *",
						}),
						triggers.scheduled({
							schedule: "30 * * * *",
						}),
					],
					env: {
						DB: bindings.d1({
							name: "svbc-monday-backup",
							id: "8f9de9e4-227c-4e8d-b27d-c158948a8a5e",
						}),
						// Write-switch flags (scripts/flags.mjs). The namespace is `FLAGS` (`sandbox-FLAGS` in
						// sandbox mode); every in-scope Worker carries the same two ids, which
						// scripts/check-worker-flags.mjs verifies.
						FLAGS: bindings.kv({
							id: "1dec1f10ebcc41e7a464179ba2b37628",
						}),
						// Monday access: the monday-auth broker's Read-only app (ReadOnlyToken entrypoint), which owns
						// the OAuth token and its refresh. src/monday/graphql.ts tokenProviderFor prefers this binding
						// over a MONDAY_API_TOKEN secret. Design: docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth",
							exportName: "ReadOnlyToken",
						}),
						// The snapshot itself: one step per board or doc (src/workflow.ts). A complete run takes about an
						// hour, which no single cron invocation gets. Trigger one by hand with
						// `pnpm exec cf workflows instances create svbc-monday-backup-snapshot`.
						SNAPSHOT: bindings.workflow({
							name: "svbc-monday-backup-snapshot",
							worker: "svbc-monday-backup",
							exportName: "SnapshotWorkflow",
						}),
					},
					exports: {
						SnapshotWorkflow: exports.workflow({
							name: "svbc-monday-backup-snapshot",
						}),
					},
				},
			};
		}
		// ── Sandbox environment ───────────────────────────────────────────────────────────────────
		// `cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys svbc-monday-backup-sandbox,
		// which snapshots the boards in the workspace named by config/backup.sandbox.json's workspaceIds
		// into the Drive folder named there, alerting a sandbox Slack channel. Rule: inbound data only,
		// no outbound data — the Drive folder and Slack channel are staff-only sinks, and
		// config/split.test.ts fails if the two configs ever share the folder.
		// Design: docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.
		// Secrets exist twice — `cf workers secrets update <NAME> --worker svbc-monday-backup-sandbox` for
		// GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY (a service account that is a
		// member of the sandbox Shared Drive only), SLACK_WEBHOOK_URL (#crm-sandbox), and
		// BACKUP_ENCRYPTION_KEY (its own key, never production's; README "Snapshot encryption").
		// BACKUP_ENCRYPTION_KEY is required in both environments: without it a run fails and alerts
		// rather than upload plaintext.
		// Monday access comes from the MONDAY_AUTH binding (the sandbox broker, consented as the
		// SVBC Sandbox Integration user), not a MONDAY_API_TOKEN secret.
		case "sandbox": {
			return {
				accountId: "f323cb191edeb5d30acc4d289427a010",
				worker: {
					name: "svbc-monday-backup-sandbox",
					compatibilityDate: "2026-08-01",
					entrypoint: "src/index.ts",
					workersDev: false,
					previewUrls: false,
					limits: {
						cpuMs: 300000,
						subrequests: 50000,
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
						DB: bindings.d1({
							name: "svbc-monday-backup-sandbox",
							id: "f3dc73a0-bf23-488f-b810-f26e79dad6f5",
						}),
						// The sandbox-FLAGS namespace.
						FLAGS: bindings.kv({
							id: "a80c21a348064e07bb9c1bff16bee1a4",
						}),
						// The sandbox broker, consented as SVBC Sandbox Integration.
						MONDAY_AUTH: bindings.worker({
							worker: "svbc-monday-auth-sandbox",
							exportName: "ReadOnlyToken",
						}),
						SNAPSHOT: bindings.workflow({
							name: "svbc-monday-backup-snapshot-sandbox",
							worker: "svbc-monday-backup-sandbox",
							exportName: "SnapshotWorkflow",
						}),
					},
					exports: {
						SnapshotWorkflow: exports.workflow({
							name: "svbc-monday-backup-snapshot-sandbox",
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
