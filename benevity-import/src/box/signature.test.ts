import { describe, it, expect } from 'vitest';
import { verifyBoxSignature } from './signature';

const NOW = new Date('2026-12-10T12:00:00Z');
const BODY = '{"trigger":"FILE.UPLOADED"}';

async function sign(key: string, body: string, timestamp: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, enc.encode(body + timestamp));
  let s = '';
  for (const b of new Uint8Array(mac)) s += String.fromCharCode(b);
  return btoa(s);
}

describe('verifyBoxSignature', () => {
  const timestamp = '2026-12-10T11:58:00.000-00:00';

  it('accepts a valid primary signature', async () => {
    const primary = await sign('k1', BODY, timestamp);
    expect(await verifyBoxSignature(BODY, { timestamp, primary }, { primary: 'k1' }, NOW)).toBe(true);
  });

  it('accepts a valid secondary when primary is rotated', async () => {
    const secondary = await sign('k2', BODY, timestamp);
    const primary = await sign('old', BODY, timestamp);
    expect(await verifyBoxSignature(BODY, { timestamp, primary, secondary }, { primary: 'new', secondary: 'k2' }, NOW)).toBe(true);
  });

  it('rejects a timestamp older than 10 minutes', async () => {
    const old = '2026-12-10T11:40:00.000-00:00';
    const primary = await sign('k1', BODY, old);
    expect(await verifyBoxSignature(BODY, { timestamp: old, primary }, { primary: 'k1' }, NOW)).toBe(false);
  });

  it('rejects an unparseable or missing timestamp', async () => {
    const primary = await sign('k1', BODY, 'garbage');
    expect(await verifyBoxSignature(BODY, { timestamp: 'garbage', primary }, { primary: 'k1' }, NOW)).toBe(false);
    expect(await verifyBoxSignature(BODY, { primary }, { primary: 'k1' }, NOW)).toBe(false);
  });

  it('rejects when no keys are configured', async () => {
    const primary = await sign('k1', BODY, timestamp);
    expect(await verifyBoxSignature(BODY, { timestamp, primary }, {}, NOW)).toBe(false);
    expect(await verifyBoxSignature(BODY, { timestamp, primary }, { primary: '' }, NOW)).toBe(false);
  });

  it('rejects a tampered body', async () => {
    const primary = await sign('k1', BODY, timestamp);
    expect(await verifyBoxSignature(BODY + ' ', { timestamp, primary }, { primary: 'k1' }, NOW)).toBe(false);
  });
});
