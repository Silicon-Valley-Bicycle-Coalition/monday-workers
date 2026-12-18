declare namespace Cloudflare {
  interface Env {
    FLAGS: KVNamespace;
    MONDAY_AUTH: Fetcher;
    BUILD_QUEUE: Queue;
    REQUEST_RATE_LIMITER: RateLimit;
    ENVIRONMENT?: string;
  }
}
