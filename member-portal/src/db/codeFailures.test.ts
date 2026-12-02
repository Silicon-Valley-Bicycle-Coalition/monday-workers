import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { D1CodeFailureStore } from './codeFailures';
import { D1MagicLinkTokenStore } from './tokens';

const NOW = '2026-11-18T09:00:00.000Z';
const BUDGET = { sinceISO: '2026-11-17T09:00:00.000Z', max: 1 };

describe('D1CodeFailureStore', () => {
  it('frees a slot when it is released', async () => {
    const tokens = new D1MagicLinkTokenStore(env.DB);
    const failures = new D1CodeFailureStore(env.DB);
    await tokens.createToken({
      tokenHash: 'tok-rel',
      donorItemIds: ['d'],
      expiresAt: '2026-11-18T09:15:00.000Z',
      requestHash: 'req-rel',
      codeHash: 'code-rel',
      emailHash: 'cf-rel',
    });

    const first = await tokens.takeCodeAttempt('req-rel', NOW, 5, BUDGET);
    expect(first?.failureSlot).not.toBeNull();
    expect((await tokens.takeCodeAttempt('req-rel', NOW, 5, BUDGET))?.failureSlot).toBeNull();
    await failures.releaseFailure(first!.failureSlot!);
    expect((await tokens.takeCodeAttempt('req-rel', NOW, 5, BUDGET))?.failureSlot).not.toBeNull();
  });

  it('counts wrong guesses across every address since the cutoff', async () => {
    const insert = env.DB.prepare('INSERT INTO code_failures (email_hash, failed_at) VALUES (?1, ?2)');
    await insert.bind('count-a', '2030-01-01T10:30:00.000Z').run();
    await insert.bind('count-b', '2030-01-01T11:15:00.000Z').run();
    await insert.bind('count-c', '2030-01-01T11:45:00.000Z').run();

    expect(await new D1CodeFailureStore(env.DB).countSince('2030-01-01T11:00:00.000Z')).toBe(2);
  });
});
