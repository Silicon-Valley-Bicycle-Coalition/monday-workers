import { describe, it, expect } from 'vitest';
import { cfD1QueryArgs, d1Database, d1Results, MODES } from './end-sessions-lib.mjs';
import { configFor } from '../test/cloudflareConfig';

describe('end-sessions: reading D1 with cf', () => {
  it('takes each mode’s portal database from cloudflare.config.ts', () => {
    expect(MODES).toEqual(['production', 'sandbox']);
    expect(d1Database(configFor('production'))).toEqual({ name: 'svbc-member-portal', id: 'de5bdf9d-d1fd-4f8c-aeb5-d49df43a6c41' });
    expect(d1Database(configFor('sandbox'))).toEqual({ name: 'svbc-member-portal-sandbox', id: '490a0d98-e168-46eb-a4ee-ef28ecf92043' });
    expect(() => d1Database({ worker: { env: {} } })).toThrow(/no d1 binding DB/);
  });

  it('queries by database id, adding --mode only for the sandbox', () => {
    expect(cfD1QueryArgs('db', 'SELECT 1')).toEqual(['exec', 'cf', 'd1', 'query', 'db', '--sql', 'SELECT 1']);
    expect(cfD1QueryArgs('db', 'SELECT 1', 'sandbox')).toEqual(['exec', 'cf', 'd1', 'query', 'db', '--sql', 'SELECT 1', '--mode', 'sandbox']);
  });

  it('reads the per-statement results cf prints', () => {
    const out = JSON.stringify([{ results: [{ sessions: 1, links: 0 }], success: true, meta: {} }]);
    expect(d1Results(out)[0].results).toEqual([{ sessions: 1, links: 0 }]);
    expect(() => d1Results('{"success":false}')).toThrow(/no results array/);
  });
});
