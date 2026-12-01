import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { D1SessionStore } from './sessions';

describe('D1SessionStore', () => {
  it('creates a session and reads back its donor item ids while unexpired', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({
      sessionHash: 'session-1',
      donorItemIds: ['donor-1', 'donor-2'],
      expiresAt: '2026-08-23T00:00:00.000Z',
      emailHash: 'h1',
      orgGrants: [],
    });

    const result = await store.getSession('session-1', '2026-08-22T12:00:00.000Z');
    expect(result).toEqual({ donorItemIds: ['donor-1', 'donor-2'], emailHash: 'h1', orgGrants: [], scope: 'full', linkStage: null });
  });

  it('returns null once the session has expired', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({
      sessionHash: 'session-2',
      donorItemIds: ['donor-3'],
      expiresAt: '2026-08-22T00:00:00.000Z',
      emailHash: null,
      orgGrants: [],
    });

    expect(await store.getSession('session-2', '2026-08-23T00:00:00.000Z')).toBeNull();
  });

  it('returns null for an unknown session hash', async () => {
    const store = new D1SessionStore(env.DB);
    expect(await store.getSession('does-not-exist', '2026-08-22T00:00:00.000Z')).toBeNull();
  });

  it('deletes a session so it can no longer be read', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({
      sessionHash: 'session-4',
      donorItemIds: ['donor-4'],
      expiresAt: '2026-08-23T00:00:00.000Z',
      emailHash: null,
      orgGrants: [],
    });

    await store.deleteSession('session-4');

    expect(await store.getSession('session-4', '2026-08-22T12:00:00.000Z')).toBeNull();
  });

  it('returns emailHash null for a session created with null', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({ sessionHash: 'session-5', donorItemIds: ['d'], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: null, orgGrants: [] });
    expect(await store.getSession('session-5', '2026-08-22T12:00:00.000Z')).toEqual({ donorItemIds: ['d'], emailHash: null, orgGrants: [], scope: 'full', linkStage: null });
  });

  it('returns emailHash null for a row written before migration 0008 set the column', async () => {
    await env.DB.prepare(`INSERT INTO sessions (session_hash, donor_item_ids, expires_at) VALUES (?1, ?2, ?3)`)
      .bind('session-6', JSON.stringify(['d']), '2026-08-23T00:00:00.000Z')
      .run();
    const store = new D1SessionStore(env.DB);
    expect(await store.getSession('session-6', '2026-08-22T12:00:00.000Z')).toEqual({ donorItemIds: ['d'], emailHash: null, orgGrants: [], scope: 'full', linkStage: null });
  });

  it('round-trips org grants and reads a NULL column as none', async () => {
    const store = new D1SessionStore(env.DB);
    const orgGrants = [{ orgItemId: 'o1', affiliationItemId: 'a1', via: 'workEmail' as const, personItemId: 'p1' }];
    await store.createSession({ sessionHash: 'session-og', donorItemIds: [], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: null, orgGrants });
    expect((await store.getSession('session-og', '2026-08-22T00:00:00.000Z'))!.orgGrants).toEqual(orgGrants);

    await env.DB.prepare(`INSERT INTO sessions (session_hash, donor_item_ids, expires_at) VALUES ('session-old', '[]', '2026-08-23T00:00:00.000Z')`).run();
    expect((await store.getSession('session-old', '2026-08-22T00:00:00.000Z'))!.orgGrants).toEqual([]);
  });
});

describe('D1SessionStore scope', () => {
  it('stores an email-scope session with the stage of the link it came from', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({ sessionHash: 'scope-1', donorItemIds: ['5'], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: null, orgGrants: [], scope: 'email', linkStage: 'welcome-day-after' });
    expect(await store.getSession('scope-1', '2026-08-22T12:00:00.000Z')).toEqual({ donorItemIds: ['5'], emailHash: null, orgGrants: [], scope: 'email', linkStage: 'welcome-day-after' });
  });

  it('reads a session created without a scope as a full one', async () => {
    const store = new D1SessionStore(env.DB);
    await store.createSession({ sessionHash: 'scope-2', donorItemIds: ['5'], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: null, orgGrants: [] });
    await env.DB.prepare(`INSERT INTO sessions (session_hash, donor_item_ids, expires_at) VALUES ('scope-3', '["6"]', '2026-08-23T00:00:00.000Z')`).run();
    expect(await store.getSession('scope-2', '2026-08-22T12:00:00.000Z')).toMatchObject({ scope: 'full', linkStage: null });
    expect(await store.getSession('scope-3', '2026-08-22T12:00:00.000Z')).toMatchObject({ scope: 'full', linkStage: null });
  });

  it('reads an unknown scope as email, the narrower one', async () => {
    await env.DB.prepare(`INSERT INTO sessions (session_hash, donor_item_ids, expires_at, scope) VALUES ('scope-4', '["6"]', '2026-08-23T00:00:00.000Z', 'other')`).run();
    expect(await new D1SessionStore(env.DB).getSession('scope-4', '2026-08-22T12:00:00.000Z')).toMatchObject({ scope: 'email' });
  });
});
