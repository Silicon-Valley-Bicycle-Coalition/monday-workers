import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// A D1Database-shaped adapter over node:sqlite, for tests that run in Node (vitest here is not the
// Workers pool). Only the surface the Worker uses: prepare().bind().first()/all()/run(), batch().
// batch() is one transaction, like D1's: a failing statement rolls the rest back.
class Statement {
  private values: SQLInputValue[] = [];
  constructor(private db: DatabaseSync, readonly sql: string) {}
  bind(...values: unknown[]): this {
    this.values = values as SQLInputValue[];
    return this;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true }> {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[], success: true };
  }
  async run(): Promise<{ success: true; meta: { changes: number } }> {
    return this.runSync();
  }
  runSync(): { success: true; meta: { changes: number } } {
    const r = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
}

export function createD1(migrationsDir = join(import.meta.dirname, '..', 'migrations')): D1Database {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrationsDir).filter((f: string) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  const d1 = {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => s.runSync());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return d1 as unknown as D1Database;
}
