import type { MondayTokenSource } from './monday/graphql';

// The Worker's environment. Kept apart from src/types.ts so the snapshot types stay free of the
// Workers runtime and can be shared with the Node restore CLI (scripts/restore.ts).
//
// Bindings (D1, etc.) come from the generated Cloudflare.Env
// (`pnpm run typecheck` regenerates .cloudflare/types from cloudflare.config.ts with `cf workers types`);
// only secrets and MONDAY_AUTH are declared here. MONDAY_AUTH is generated as an untyped Service,
// so it is omitted and restated as the broker's RPC shape.
export interface Env extends Omit<Cloudflare.Env, 'MONDAY_AUTH'> {
  // Write-switch flags KV (src/flags.ts).
  FLAGS: KVNamespace;
  // Monday access: the monday-auth broker's ReadOnlyToken entrypoint (cloudflare.config.ts). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  // The restore CLI (scripts/restore.ts) keeps reading MONDAY_API_TOKEN from the operator's shell.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  GOOGLE_SERVICE_ACCOUNT_EMAIL: string;
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: string;
  SLACK_WEBHOOK_URL: string;
  // 32 random bytes, base64 (`openssl rand -base64 32`): encrypts every snapshot file before upload
  // (src/crypto/snapshotCipher.ts, issue GL#112). Required: a run without it fails and alerts.
  BACKUP_ENCRYPTION_KEY: string;
  // Set only by cloudflare.config.ts's sandbox mode (a text binding). Unset = production. See src/environment.ts.
  ENVIRONMENT?: string;
}
