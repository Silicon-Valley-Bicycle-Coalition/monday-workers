import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRateLimitNamespaces } from './check-rate-limit-namespaces.mjs';
import { loadAllConfigs } from './lib/cloudflare-config.mjs';

const rl = (namespace) => ({ type: 'rate-limit', namespace, simple: { limit: 60, period: 60 } });
const w = (env) => ({ worker: { name: 'w', env } });

describe('checkRateLimitNamespaces', () => {
  it('passes when namespaces are unique, including across modes', () => {
    assert.deepEqual(checkRateLimitNamespaces({
      a: { production: w({ REQUEST_RATE_LIMITER: rl('1') }), sandbox: w({ REQUEST_RATE_LIMITER: rl('2') }) },
      b: { production: w({ REQUEST_RATE_LIMITER: rl('3'), OTHER: { type: 'kv', id: '1' } }) },
    }), []);
  });
  it('flags a namespace shared by two Workers', () => {
    const p = checkRateLimitNamespaces({
      a: { production: w({ REQUEST_RATE_LIMITER: rl('1') }) },
      b: { production: w({ REQUEST_RATE_LIMITER: rl('1') }) },
    });
    assert.deepEqual(p, ['namespace 1 is shared by: a/cloudflare.config.ts REQUEST_RATE_LIMITER; b/cloudflare.config.ts REQUEST_RATE_LIMITER']);
  });
  it('flags a namespace reused between production and sandbox, and across id types', () => {
    const p = checkRateLimitNamespaces({ a: { production: w({ R: rl('1') }), sandbox: w({ R: rl(1) }) } });
    assert.equal(p.length, 1);
    assert.match(p[0], /a\/cloudflare\.config\.ts R; a\/cloudflare\.config\.ts --mode sandbox R/);
  });
  it('flags two bindings in one mode sharing a namespace', () => {
    assert.equal(checkRateLimitNamespaces({ a: { production: w({ LOGIN_RATE_LIMITER: rl('1'), REQUEST_RATE_LIMITER: rl('1') }) } }).length, 1);
  });
  it('passes on the real repo configs', async () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    assert.deepEqual(checkRateLimitNamespaces(await loadAllConfigs(root)), []);
  });
});
