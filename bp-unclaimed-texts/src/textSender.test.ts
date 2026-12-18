import { describe, it, expect, vi, afterEach } from 'vitest';
import { senderFor, DryRunSender } from './textSender';

afterEach(() => vi.restoreAllMocks());

describe('senderFor', () => {
  it('gives the dry-run sender', () => {
    expect(senderFor('dry-run', 'sandbox')).toBeInstanceOf(DryRunSender);
  });

  it('refuses any other sender', () => {
    expect(() => senderFor('twilio' as never, 'production')).toThrow(/unknown sender/);
  });
});

describe('DryRunSender', () => {
  it('logs the check-in and length, never the number or the words', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new DryRunSender('sandbox').send({ checkInId: 7, to: '+14085550101', body: 'SVBC Bike Valet: hello' });
    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({ event: 'bp-unclaimed-dry-run', environment: 'sandbox', checkInId: 7, length: 22 });
    expect(line).not.toContain('4085550101');
    expect(line).not.toContain('hello');
  });
});
