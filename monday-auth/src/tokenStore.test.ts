import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { D1AppTokenStore } from './tokenStore';
import { TEST_ENC_KEY } from '../test/enc-key';

const seed = {
  app: 'sync' as const,
  accessToken: 'acc1',
  refreshToken: 'ref1',
  accessTokenExpiresAt: '2026-10-30T12:00:00.000Z',
  authorizedUserId: '42',
};
const refreshed = { accessToken: 'acc2', refreshToken: 'ref2', accessTokenExpiresAt: '2026-10-30T13:00:00.000Z' };
const now = new Date('2026-10-30T11:00:00.000Z');

describe('D1AppTokenStore', () => {
  it('returns null for an app with no row, and round-trips a saved one', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    expect(await store.get('sync')).toBeNull();
    await store.save(seed);
    expect(await store.get('sync')).toEqual({
      ...seed,
      status: 'ok',
      version: 1,
      lastRefreshErrorAt: null,
      refreshFailingSince: null,
      refreshErrorAlertedAt: null,
    });
    expect(await store.get('portal')).toBeNull();
  });

  it('stores both tokens encrypted, and a wrong key cannot read them', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    const raw = await env.DB.prepare('SELECT access_token, refresh_token FROM oauth_tokens').first<{ access_token: string; refresh_token: string }>();
    expect(raw?.access_token).toMatch(/^enc:v2:/);
    expect(raw?.refresh_token).toMatch(/^enc:v2:/);
    expect(JSON.stringify(raw)).not.toContain('acc1');
    expect(JSON.stringify(raw)).not.toContain('ref1');
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    await store.saveRefreshed('sync', refreshed, 1, 'lease-a', '42');
    const after = await env.DB.prepare('SELECT access_token, refresh_token FROM oauth_tokens').first<{ access_token: string; refresh_token: string }>();
    expect(after?.access_token).toMatch(/^enc:v2:/);
    expect(await store.get('sync')).toMatchObject(refreshed);
    const otherKey = Buffer.alloc(32, 1).toString('base64');
    await expect(new D1AppTokenStore(env.DB, otherKey, 'sandbox').get('sync')).rejects.toThrow(/could not decrypt/);
  });

  it('fails closed without a valid key, and refuses a plaintext row', async () => {
    await expect(new D1AppTokenStore(env.DB, undefined, 'sandbox').save(seed)).rejects.toThrow(/TOKEN_ENC_KEY/);
    await expect(new D1AppTokenStore(env.DB, 'not-a-key', 'sandbox').save(seed)).rejects.toThrow(/TOKEN_ENC_KEY/);
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (app, access_token, refresh_token, access_token_expires_at, authorized_user_id, status, version, updated_at)
       VALUES ('sync', 'plain-acc', 'plain-ref', '2026-10-30T12:00:00.000Z', '42', 'ok', 1, '2026-10-30T10:00:00.000Z')`
    ).run();
    await expect(new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox').get('sync')).rejects.toThrow(/not encrypted/);
  });

  const rawPair = () =>
    env.DB.prepare("SELECT access_token, refresh_token FROM oauth_tokens WHERE app = 'sync'").first<{ access_token: string; refresh_token: string }>();

  it('a pair copied into another app\'s row does not decrypt', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.save({ ...seed, app: 'portal', accessToken: 'p-acc', refreshToken: 'p-ref' });
    await env.DB.prepare(
      `UPDATE oauth_tokens SET access_token = (SELECT access_token FROM oauth_tokens WHERE app = 'sync'),
                               refresh_token = (SELECT refresh_token FROM oauth_tokens WHERE app = 'sync') WHERE app = 'portal'`
    ).run();
    await expect(store.get('portal')).rejects.toThrow(/could not decrypt/);
    expect(await store.get('sync')).toMatchObject({ accessToken: 'acc1' });
  });

  it('a pair does not decrypt once the row\'s user is edited, or in another environment', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await expect(new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'production').get('sync')).rejects.toThrow(/could not decrypt/);
    await env.DB.prepare("UPDATE oauth_tokens SET authorized_user_id = '43' WHERE app = 'sync'").run();
    await expect(store.get('sync')).rejects.toThrow(/could not decrypt/);
  });

  it('saveRefreshed refuses a row whose user changed', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    expect(await store.saveRefreshed('sync', refreshed, 1, 'lease-a', '43')).toBe(false);
    expect((await store.get('sync'))?.accessToken).toBe('acc1');
  });

  // A value as the cipher wrote it before v2: only the column name bound.
  async function legacyCiphertext(plaintext: string, column: string): Promise<string> {
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(column) }, key, new TextEncoder().encode(plaintext));
    return `enc:v1:${b64(iv)}:${b64(new Uint8Array(data))}`;
  }

  it('reads a v1 pair once and rewrites it bound to its app, user and environment', async () => {
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (app, access_token, refresh_token, access_token_expires_at, authorized_user_id, status, version, updated_at)
       VALUES ('sync', ?1, ?2, '2026-10-30T12:00:00.000Z', '42', 'ok', 5, '2026-10-30T10:00:00.000Z')`
    )
      .bind(await legacyCiphertext('old-acc', 'access_token'), await legacyCiphertext('old-ref', 'refresh_token'))
      .run();
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    expect(await store.get('sync')).toMatchObject({ accessToken: 'old-acc', refreshToken: 'old-ref', version: 5 });
    const after = await rawPair();
    expect(after?.access_token).toMatch(/^enc:v2:/);
    expect(after?.refresh_token).toMatch(/^enc:v2:/);
    expect(await store.get('sync')).toMatchObject({ accessToken: 'old-acc', refreshToken: 'old-ref', version: 5 });
    expect(await rawPair()).toEqual(after); // already v2: not rewritten again
    await expect(new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'production').get('sync')).rejects.toThrow(/could not decrypt/);
  });

  it('statuses reads every app without the key', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.save({ ...seed, app: 'portal' });
    await store.markNeedsConsent('portal', 1);
    expect(await new D1AppTokenStore(env.DB, undefined, 'sandbox').statuses()).toEqual(new Map([['sync', 'ok'], ['portal', 'needs_consent']]));
  });

  it('refuses a row authorized by another Monday user', async () => {
    await new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox').save(seed);
    expect(await new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox', '42').get('sync')).toMatchObject({ accessToken: 'acc1' });
    await expect(new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox', '43').get('sync')).rejects.toThrow(/another Monday user/);
  });

  it('only one of two leases wins', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    const [a, b] = await Promise.all([
      store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000),
      store.acquireRefreshLease('sync', 1, 'lease-b', now, 60_000),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('an expired lease can be taken over', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    expect(await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000)).toBe(true);
    expect(await store.acquireRefreshLease('sync', 1, 'lease-b', new Date(now.getTime() + 61_000), 60_000)).toBe(true);
  });

  it('saveRefreshed writes, bumps the version and clears the lease', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    expect(await store.saveRefreshed('sync', refreshed, 1, 'lease-a', '42')).toBe(true);
    expect(await store.get('sync')).toMatchObject({ ...refreshed, version: 2, authorizedUserId: '42' });
    // Lease cleared: a new caller at version 2 can take it.
    expect(await store.acquireRefreshLease('sync', 2, 'lease-b', now, 60_000)).toBe(true);
  });

  it('saveRefreshed fails when the version moved', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    await store.save({ ...seed, accessToken: 'reseeded' }); // version 2, lease cleared
    expect(await store.saveRefreshed('sync', refreshed, 1, 'lease-a', '42')).toBe(false);
    expect((await store.get('sync'))?.accessToken).toBe('reseeded');
  });

  it('saveRefreshed fails when another caller holds the lease', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    expect(await store.saveRefreshed('sync', refreshed, 1, 'lease-b', '42')).toBe(false);
    expect((await store.get('sync'))?.accessToken).toBe('acc1');
  });

  it('releaseRefreshLease frees only the holder\'s lease', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    await store.releaseRefreshLease('sync', 'lease-b');
    expect(await store.acquireRefreshLease('sync', 1, 'lease-c', now, 60_000)).toBe(false);
    await store.releaseRefreshLease('sync', 'lease-a');
    expect(await store.acquireRefreshLease('sync', 1, 'lease-c', now, 60_000)).toBe(true);
  });

  it('keeps apps independent', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.save({ ...seed, app: 'portal', accessToken: 'p' });
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    expect(await store.acquireRefreshLease('portal', 1, 'lease-b', now, 60_000)).toBe(true);
  });

  it('markNeedsConsent returns true once, then false', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    expect(await store.markNeedsConsent('sync', 1)).toBe(true);
    expect((await store.get('sync'))?.status).toBe('needs_consent');
    expect(await store.markNeedsConsent('sync', 1)).toBe(false);
    expect(await store.markNeedsConsent('portal', 1)).toBe(false); // no row
  });

  it('markNeedsConsent does nothing when the version moved (an old-generation invalid_grant)', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.save({ ...seed, accessToken: 'reconsented' }); // version 2
    expect(await store.markNeedsConsent('sync', 1)).toBe(false);
    expect(await store.get('sync')).toMatchObject({ status: 'ok', accessToken: 'reconsented' });
  });

  it('recordRefreshError keeps the streak start, moves the last-error time, and is version-gated', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    const later = new Date(now.getTime() + 30 * 60_000);
    await store.recordRefreshError('sync', 1, now);
    await store.recordRefreshError('sync', 1, later);
    expect(await store.get('sync')).toMatchObject({
      refreshFailingSince: now.toISOString(),
      lastRefreshErrorAt: later.toISOString(),
      refreshErrorAlertedAt: null,
    });
    await store.recordRefreshError('sync', 7, new Date(later.getTime() + 1)); // stale version: no-op
    expect((await store.get('sync'))?.lastRefreshErrorAt).toBe(later.toISOString());
  });

  it('markRefreshErrorAlerted returns true once per failing streak, and only while failing', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    expect(await store.markRefreshErrorAlerted('sync', 1, now)).toBe(false); // not failing
    await store.recordRefreshError('sync', 1, now);
    expect(await store.markRefreshErrorAlerted('sync', 2, now)).toBe(false); // wrong version
    expect(await store.markRefreshErrorAlerted('sync', 1, now)).toBe(true);
    expect(await store.markRefreshErrorAlerted('sync', 1, now)).toBe(false);
    expect((await store.get('sync'))?.refreshErrorAlertedAt).toBe(now.toISOString());
  });

  it('saveRefreshed and save clear the refresh-error state, so the next streak alerts again', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.recordRefreshError('sync', 1, now);
    await store.markRefreshErrorAlerted('sync', 1, now);
    await store.acquireRefreshLease('sync', 1, 'lease-a', now, 60_000);
    expect(await store.saveRefreshed('sync', refreshed, 1, 'lease-a', '42')).toBe(true);
    const cleared = { lastRefreshErrorAt: null, refreshFailingSince: null, refreshErrorAlertedAt: null };
    expect(await store.get('sync')).toMatchObject({ version: 2, ...cleared });

    await store.recordRefreshError('sync', 2, now);
    expect(await store.markRefreshErrorAlerted('sync', 2, now)).toBe(true);
    await store.save(seed); // re-consent
    expect(await store.get('sync')).toMatchObject({ version: 3, ...cleared });
  });

  it('save after needs_consent resets status to ok', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.save(seed);
    await store.markNeedsConsent('sync', 1);
    await store.save(seed);
    expect(await store.get('sync')).toMatchObject({ status: 'ok', version: 2 });
  });

  it('takePending returns the verifier once and deletes on read', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.putPending('st1', 'portal', 'verifier', 'https://a.test/oauth/callback', now);
    expect(await store.takePending('st1', new Date(now.getTime() + 60_000))).toEqual({
      app: 'portal',
      codeVerifier: 'verifier',
      redirectUri: 'https://a.test/oauth/callback',
    });
    expect(await store.takePending('st1', now)).toBeNull();
  });

  it('takePending returns null after 10 minutes and deletes on read', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.putPending('st2', 'portal', 'verifier', 'https://a.test/oauth/callback', now);
    expect(await store.takePending('st2', new Date(now.getTime() + 10 * 60_000 + 1))).toBeNull();
    const row = await env.DB.prepare('SELECT 1 FROM oauth_pending WHERE state = ?1').bind('st2').first();
    expect(row).toBeNull();
  });

  it('purgeExpiredPending deletes only rows older than 10 minutes and reports the count', async () => {
    const store = new D1AppTokenStore(env.DB, TEST_ENC_KEY, 'sandbox');
    await store.putPending('old', 'portal', 'v1', 'https://a.test/cb', now);
    await store.putPending('new', 'sync', 'v2', 'https://a.test/cb', new Date(now.getTime() + 9 * 60_000));
    const purged = await store.purgeExpiredPending(new Date(now.getTime() + 10 * 60_000 + 1));
    expect(purged).toBe(1);
    expect(await store.takePending('old', now)).toBeNull();
    expect(await store.takePending('new', new Date(now.getTime() + 10 * 60_000))).toEqual({ app: 'sync', codeVerifier: 'v2', redirectUri: 'https://a.test/cb' });
  });
});
