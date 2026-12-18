import { describe, it, expect } from 'vitest';
import { modeFromArgs, d1Database, cfD1QueryArgs, d1Rows, describeCfFailure, queryRows } from './cf-d1-lib.mjs';
import { configFor } from '../test/cloudflareConfig';

describe('modeFromArgs', () => {
  it('is production with no flag', () => {
    expect(modeFromArgs(['node', 'x.mjs', '--dry-run'], 'x')).toBe('production');
  });

  it('takes --mode sandbox, and the older --env sandbox', () => {
    expect(modeFromArgs(['--mode', 'sandbox'], 'x')).toBe('sandbox');
    expect(modeFromArgs(['--env', 'sandbox'], 'x')).toBe('sandbox');
    expect(modeFromArgs(['--mode', 'production'], 'x')).toBe('production');
  });

  it('rejects any other mode', () => {
    expect(() => modeFromArgs(['--mode', 'sandox'], 'redrive-failed')).toThrow(/^redrive-failed: --mode must be sandbox/);
  });
});

describe('d1Database', () => {
  it("reads each mode's DB binding from cloudflare.config.ts, and the two never share a database", () => {
    const prod = d1Database(configFor('production'));
    const sandbox = d1Database(configFor('sandbox'));
    expect(prod).toEqual({ binding: 'DB', name: 'svbc-funraise-sync', id: '526c360c-0aa9-476d-af51-3de46b5e2f0b' });
    expect(sandbox).toEqual({ binding: 'DB', name: 'svbc-funraise-sync-sandbox', id: '2a4c4171-740b-4d09-a118-2ce055749d71' });
  });

  it('throws when the binding is missing or not D1', () => {
    expect(() => d1Database({ worker: { env: {} } })).toThrow(/no d1 binding DB/);
    expect(() => d1Database({ worker: { env: { DB: { type: 'kv', id: 'x' } } } })).toThrow(/no d1 binding DB/);
  });
});

describe('cfD1QueryArgs', () => {
  it('queries by database id, adding --mode only for the sandbox', () => {
    expect(cfD1QueryArgs('id-1', 'SELECT 1')).toEqual(['exec', 'cf', 'd1', 'query', 'id-1', '--sql', 'SELECT 1']);
    expect(cfD1QueryArgs('id-2', 'SELECT 1', 'sandbox')).toEqual(['exec', 'cf', 'd1', 'query', 'id-2', '--sql', 'SELECT 1', '--mode', 'sandbox']);
  });
});

describe('d1Rows', () => {
  it("returns the first statement's rows", () => {
    const out = JSON.stringify([{ results: [{ a: 1 }], success: true, meta: {} }, { results: [{ b: 2 }], success: true, meta: {} }]);
    expect(d1Rows(out)).toEqual([{ a: 1 }]);
  });

  it('throws on output without a results array', () => {
    expect(() => d1Rows('{"ok":true}')).toThrow(/no results array/);
  });
});

describe('describeCfFailure', () => {
  it("uses the tail of cf's stderr, without colour codes", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
    const err = Object.assign(new Error('Command failed'), { stdout: '', stderr: `\u001b[31m${lines}\u001b[0m` });
    expect(describeCfFailure(err)).toBe(lines.split('\n').slice(-8).join('\n'));
  });

  it("uses the messages of cf's JSON rate-limit error", () => {
    const stderr = JSON.stringify({ type: 'rate_limit_error', status: 429, errors: [{ code: 971, message: 'Please wait and consider throttling your request speed' }] });
    const err = Object.assign(new Error('Command failed'), { stdout: '', stderr });
    expect(describeCfFailure(err)).toBe('Please wait and consider throttling your request speed');
  });

  it('falls back to stdout, then to the first line of the error message, never the whole command', () => {
    expect(describeCfFailure(Object.assign(new Error('x'), { stdout: 'not logged in', stderr: '' }))).toBe('not logged in');
    expect(describeCfFailure(new Error('Command failed: pnpm exec cf ...\nsecond line'))).toBe('Command failed: pnpm exec cf ...');
  });

  it('copes with a non-error value', () => {
    expect(describeCfFailure(undefined)).toBe('undefined');
  });
});

describe('queryRows', () => {
  it('runs pnpm exec cf d1 query from the Worker directory and parses the rows', () => {
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      return JSON.stringify([{ results: [{ entity_id: '7' }], success: true, meta: {} }]);
    };
    expect(queryRows(exec, '/w', 'db-id', 'SELECT 1', 'sandbox')).toEqual([{ entity_id: '7' }]);
    expect(calls).toEqual([{ cmd: 'pnpm', args: ['exec', 'cf', 'd1', 'query', 'db-id', '--sql', 'SELECT 1', '--mode', 'sandbox'], cwd: '/w' }]);
  });

  it("throws cf's reason when the command fails", () => {
    const exec = () => {
      throw Object.assign(new Error('Command failed'), { stdout: '', stderr: 'Not logged in. Run cf auth login.' });
    };
    expect(() => queryRows(exec, '/w', 'db-id', 'SELECT 1')).toThrow('Not logged in. Run cf auth login.');
  });
});
