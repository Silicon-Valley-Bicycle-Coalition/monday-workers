import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import migration from '../migrations/0001_create_texts.sql?raw';
import { claimText, releaseText } from './textGuard';

// A minimal D1Database over node:sqlite, enough for prepare().bind().first()/run(), so the real
// SQL runs against the real migration. Same helper as bp-feedback-notify/src/sendGuard.test.ts.
function sqliteD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec(migration);
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bound = (params: unknown[]) => ({
        async first() {
          return (stmt.get(...(params as never[])) as unknown) ?? null;
        },
        async run() {
          const result = stmt.run(...(params as never[]));
          return { success: true, meta: { changes: Number(result.changes) } };
        },
      });
      return { bind: (...params: unknown[]) => bound(params) };
    },
  } as unknown as D1Database;
}

const T0 = 1_800_000_000_000;

describe('claimText / releaseText', () => {
  let db: D1Database;
  beforeEach(() => {
    db = sqliteD1();
  });

  it('claims a check-in that was never texted', async () => {
    expect(await claimText(db, 101, 9, T0)).toBe(true);
  });

  it('never claims the same check-in twice, however much later', async () => {
    expect(await claimText(db, 101, 9, T0)).toBe(true);
    expect(await claimText(db, 101, 9, T0 + 365 * 24 * 3_600_000)).toBe(false);
  });

  it('claims different check-ins independently', async () => {
    expect(await claimText(db, 101, 9, T0)).toBe(true);
    expect(await claimText(db, 102, 9, T0)).toBe(true);
  });

  it('frees a check-in after a failed send', async () => {
    await claimText(db, 101, 9, T0);
    await releaseText(db, 101, T0);
    expect(await claimText(db, 101, 9, T0 + 1)).toBe(true);
  });

  it('leaves a newer claim alone', async () => {
    await claimText(db, 101, 9, T0);
    await releaseText(db, 101, T0 - 1);
    expect(await claimText(db, 101, 9, T0 + 1)).toBe(false);
  });
});
