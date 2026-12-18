declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    FLAGS: KVNamespace;
    MONDAY_API_TOKEN?: string;
    // Worker secret (cf workers secrets update MONDAY_SIGNING_SECRET): the Monday app's Signing Secret.
    MONDAY_SIGNING_SECRET?: string;
    TEST_MIGRATIONS: import('cloudflare:test').D1Migration[];
    ENVIRONMENT?: string;
  }
}
