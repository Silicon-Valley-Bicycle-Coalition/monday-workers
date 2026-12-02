import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { endSessionsSql } from './endSessions';
import { sha256Hex } from '../crypto/hash';

// base keeps each test's item ids apart: the statements aren't limited to one test's rows.
async function seed(prefix: string, emailHash: string, other: string, base: number) {
  const [a, b, c] = [String(base + 1), String(base + 2), String(base + 3)];
  const session = env.DB.prepare('INSERT INTO sessions (session_hash, donor_item_ids, expires_at, email_hash) VALUES (?1, ?2, ?3, ?4)');
  await session.bind(`${prefix}-s1`, JSON.stringify([a, b]), '2030-01-01T00:00:00.000Z', emailHash).run();
  await session.bind(`${prefix}-s2`, JSON.stringify([c]), '2030-01-01T00:00:00.000Z', other).run();
  // A letter link (no address) for b, a used sign-in link and an unused one for the address.
  const token = env.DB.prepare('INSERT INTO magic_link_tokens (token_hash, donor_item_ids, expires_at, used_at, email_hash) VALUES (?1, ?2, ?3, ?4, ?5)');
  await token.bind(`${prefix}-t1`, JSON.stringify([b]), '2030-01-01T00:00:00.000Z', null, null).run();
  await token.bind(`${prefix}-t2`, JSON.stringify([a]), '2030-01-01T00:00:00.000Z', '2029-12-31T00:00:00.000Z', emailHash).run();
  await token.bind(`${prefix}-t3`, JSON.stringify([a]), '2030-01-01T00:00:00.000Z', null, emailHash).run();
}

async function remaining(prefix: string) {
  const s = await env.DB.prepare('SELECT session_hash FROM sessions WHERE session_hash LIKE ?1 ORDER BY 1').bind(`${prefix}-%`).all<{ session_hash: string }>();
  const t = await env.DB.prepare('SELECT token_hash FROM magic_link_tokens WHERE token_hash LIKE ?1 ORDER BY 1').bind(`${prefix}-%`).all<{ token_hash: string }>();
  return { sessions: s.results.map((r) => r.session_hash), tokens: t.results.map((r) => r.token_hash) };
}

async function run(sql: { count: string; deletes: string[] }) {
  const counts = await env.DB.prepare(sql.count).first<{ sessions: number; links: number }>();
  for (const statement of sql.deletes) await env.DB.prepare(statement).run();
  return counts;
}

describe('endSessionsSql', () => {
  it('by address: ends its sessions and unused links, leaves others and used links', async () => {
    const hash = await sha256Hex('member@example.org');
    await seed('end-e', hash, await sha256Hex('someone@example.org'), 1000);

    expect(await run(endSessionsSql({ kind: 'email', emailHash: hash }))).toEqual({ sessions: 1, links: 1 });
    expect(await remaining('end-e')).toEqual({ sessions: ['end-e-s2'], tokens: ['end-e-t1', 'end-e-t2'] });
  });

  it('by person: ends every session and unused link that lists the item, letter links included', async () => {
    await seed('end-p', await sha256Hex('a@example.org'), await sha256Hex('b@example.org'), 2000);

    expect(await run(endSessionsSql({ kind: 'person', personItemId: '2002' }))).toEqual({ sessions: 1, links: 1 });
    expect(await remaining('end-p')).toEqual({ sessions: ['end-p-s2'], tokens: ['end-p-t2', 'end-p-t3'] });
  });

  it('does not match an item id that is only a substring of another', async () => {
    await seed('end-x', await sha256Hex('c@example.org'), await sha256Hex('d@example.org'), 3000);

    expect(await run(endSessionsSql({ kind: 'person', personItemId: '300' }))).toEqual({ sessions: 0, links: 0 });
  });

  it('by person: also ends a rep session that lists the person only in its org grants', async () => {
    const grant = (personItemId: string | null) =>
      JSON.stringify([{ orgItemId: '9', affiliationItemId: '8', via: 'workEmail', personItemId }]);
    const session = env.DB.prepare('INSERT INTO sessions (session_hash, donor_item_ids, expires_at, org_grants) VALUES (?1, ?2, ?3, ?4)');
    await session.bind('end-g-s1', '[]', '2030-01-01T00:00:00.000Z', grant('4001')).run();
    await session.bind('end-g-s2', '[]', '2030-01-01T00:00:00.000Z', grant(null)).run();
    await env.DB.prepare('INSERT INTO magic_link_tokens (token_hash, donor_item_ids, expires_at, org_grants) VALUES (?1, ?2, ?3, ?4)')
      .bind('end-g-t1', '[]', '2030-01-01T00:00:00.000Z', grant('4001'))
      .run();

    expect(await run(endSessionsSql({ kind: 'person', personItemId: '4001' }))).toEqual({ sessions: 1, links: 1 });
    expect(await remaining('end-g')).toEqual({ sessions: ['end-g-s2'], tokens: [] });
  });

  it.each([
    { kind: 'email' as const, emailHash: "x' OR 1=1 --" },
    { kind: 'email' as const, emailHash: 'A'.repeat(64) },
    { kind: 'person' as const, personItemId: "1' OR '1'='1" },
    { kind: 'person' as const, personItemId: '' },
  ])('refuses a value that is not a hash or an item id: %o', (target) => {
    expect(() => endSessionsSql(target)).toThrow(/endSessions/);
  });
});
