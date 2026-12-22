import { describe, it, expect, vi } from 'vitest';
import { env as testEnv } from 'cloudflare:test';
import worker, { memberEmailsApi, stewardshipUnsubscribeApp } from './index';
import { STEWARDSHIP_STAGES } from './stewardship/emails';
import sandboxConfig from '../config/sandbox.json';
import { validateConfig } from './config';
import { unsubscribeToken } from './stewardship/unsubscribe';
import type { Env, InboundSyncMessage, OutboundSyncMessage } from './types';

// A stand-in FLAGS namespace: `mailchimp-sync:writes` reads as `mode`.
function flags(mode: string): KVNamespace {
  return { get: vi.fn(async (key: string) => (key === 'mailchimp-sync:writes' ? mode : null)) } as unknown as KVNamespace;
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: testEnv.DB,
    OUTBOUND_QUEUE: { send: vi.fn().mockResolvedValue(undefined) } as unknown as Env['OUTBOUND_QUEUE'],
    INBOUND_QUEUE: { send: vi.fn().mockResolvedValue(undefined) } as unknown as Env['INBOUND_QUEUE'],
    MONDAY_API_TOKEN: 'token',
    MONDAY_WEBHOOK_SECRET: 'test-monday-webhook-secret',
    MAILCHIMP_API_KEY: 'key',
    MAILCHIMP_WEBHOOK_SECRET: 'test-mailchimp-webhook-secret',
    // Real local-simulated binding (see cloudflare.config.ts's REQUEST_RATE_LIMITER) — never exceeded by these
    // tests' request volume.
    REQUEST_RATE_LIMITER: testEnv.REQUEST_RATE_LIMITER,
    EMAIL: { send: vi.fn().mockResolvedValue({ messageId: 'test' }) } as unknown as SendEmail,
    STEWARDSHIP_UNSUBSCRIBE_SECRET: 'test-unsubscribe-secret',
    FLAGS: flags('on'),
    ...overrides,
  };
}

// Matches the { body, ack, retry } shape processOutboundBatch/processInboundBatch expect
// (see outbound.test.ts/inbound.test.ts's fakeMessage helpers) — a real message here, not
// an empty batch, so these tests actually exercise a consumer instead of no-op-ing.
function fakeMessage<T>(body: T): { body: T; ack: () => void; retry: () => void } {
  return { body, ack: vi.fn(), retry: vi.fn() };
}

describe('fetch', () => {
  it('serves /health', async () => {
    const res = await worker.fetch(
      new Request('https://worker.example/health'), fakeEnv(), {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
  });

  it('mounts the outbound Monday webhook route', async () => {
    const res = await worker.fetch(
      new Request('https://worker.example/webhooks/monday/donors?secret=test-monday-webhook-secret', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge: 'abc' }),
      }),
      fakeEnv(), {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc' });
  });

  it('rejects the outbound Monday webhook route without the shared secret', async () => {
    const res = await worker.fetch(
      new Request('https://worker.example/webhooks/monday/donors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge: 'abc' }),
      }),
      fakeEnv(), {} as ExecutionContext,
    );
    expect(res.status).toBe(401);
  });
});

describe('fetch — inbound', () => {
  it('mounts the inbound Mailchimp webhook route', async () => {
    const res = await worker.fetch(
      new Request('https://worker.example/webhooks/mailchimp/audience'), fakeEnv(), {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
  });

  it('rejects the inbound Mailchimp webhook POST without the shared secret', async () => {
    const res = await worker.fetch(
      new Request('https://worker.example/webhooks/mailchimp/audience', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'type=unsubscribe&data%5Bemail%5D=a%40b.com',
      }),
      fakeEnv(), {} as ExecutionContext,
    );
    expect(res.status).toBe(401);
  });
});

describe('queue dispatch', () => {
  it('routes an outbound-queue batch to processOutboundBatch, which acks a real message', async () => {
    const env = fakeEnv();
    // Stub Monday's GraphQL response so getDonorById resolves "item not found" (donor ===
    // null), taking the skip-and-ack path — proves the outbound consumer actually ran,
    // not just that the call didn't throw.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { items: [] } }) }));
    try {
      const message = fakeMessage<OutboundSyncMessage>({ donorItemId: '1' });
      const batch = { queue: 'mailchimp-sync-outbound', messages: [message] } as unknown as MessageBatch<unknown>;

      await expect(worker.queue(batch, env)).resolves.toBeUndefined();

      expect(message.ack).toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('routes an inbound-queue batch to processInboundBatch, which acks a real message', async () => {
    const env = fakeEnv();
    // Stub Mailchimp's response as 404 so getMemberInterests resolves null (contact
    // doesn't exist), taking the skip-and-ack path — same proof-of-routing reasoning.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, text: async () => 'not found' }));
    try {
      const message = fakeMessage<InboundSyncMessage>({ email: 'a@b.com' });
      const batch = { queue: 'mailchimp-sync-inbound', messages: [message] } as unknown as MessageBatch<unknown>;

      await expect(worker.queue(batch, env)).resolves.toBeUndefined();

      expect(message.ack).toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('holds an outbound message on the queue (retry at 60 s) while writes are on hold', async () => {
    const env = fakeEnv({ FLAGS: flags('hold') });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const message = { ...fakeMessage<OutboundSyncMessage>({ donorItemId: '1' }), attempts: 1 };
      const batch = { queue: 'mailchimp-sync-outbound', messages: [message] } as unknown as MessageBatch<unknown>;
      await worker.queue(batch, env);
      expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
      expect(message.ack).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('treats a missing FLAGS namespace as unknown: retries, never writes', async () => {
    const env = fakeEnv({ FLAGS: undefined });
    const message = { ...fakeMessage<InboundSyncMessage>({ email: 'a@b.com' }), attempts: 1 };
    const batch = { queue: 'mailchimp-sync-inbound', messages: [message] } as unknown as MessageBatch<unknown>;
    await worker.queue(batch, env);
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  });

  it('throws on an unrecognized queue name instead of silently routing to inbound', async () => {
    const env = fakeEnv();
    const batch = { queue: 'mailchimp-sync-typo', messages: [] } as unknown as MessageBatch<unknown>;
    await expect(worker.queue(batch, env)).rejects.toThrow('unknown queue: mailchimp-sync-typo');
    const typoDlq = { queue: 'mailchimp-sync-typo-dlq', messages: [] } as unknown as MessageBatch<unknown>;
    await expect(worker.queue(typoDlq, env)).rejects.toThrow('unknown queue: mailchimp-sync-typo-dlq');
  });

  // GL#37: the DLQs had no consumer; a dead message now marks its real D1 row.
  it('routes the outbound DLQ to the dead-letter consumer, which marks the pending row and acks', async () => {
    const env = fakeEnv();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await testEnv.DB.prepare(
        `INSERT INTO pending_outbound_syncs (donor_item_id, status, error, received_at) VALUES ('dlq-1', 'failed', 'mailchimp updateMember: HTTP 500', '2026-09-20T10:00:00.000Z')`,
      ).run();
      const message = { ...fakeMessage<OutboundSyncMessage>({ donorItemId: 'dlq-1' }), timestamp: new Date('2026-09-20T10:00:01.000Z') };
      const batch = { queue: 'mailchimp-sync-outbound-dlq', messages: [message] } as unknown as MessageBatch<unknown>;

      await expect(worker.queue(batch, env)).resolves.toBeUndefined();

      expect(message.ack).toHaveBeenCalled();
      const row = await testEnv.DB.prepare(`SELECT status, error FROM pending_outbound_syncs WHERE donor_item_id = 'dlq-1'`).first();
      expect(row).toEqual({ status: 'failed', error: 'dead-lettered after retries: mailchimp updateMember: HTTP 500' });
      // Marking is D1-only: nothing is re-sent to Monday or Mailchimp from a DLQ.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it('sends the dead-letter alert to SLACK_WEBHOOK_URL when it is set', async () => {
    const env = fakeEnv({ SLACK_WEBHOOK_URL: 'https://hooks.slack.test/dlq' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await testEnv.DB.prepare(
        `INSERT INTO pending_outbound_syncs (donor_item_id, status, error, received_at) VALUES ('dlq-2', 'failed', 'boom', '2026-09-20T10:00:00.000Z')`,
      ).run();
      const message = { ...fakeMessage<OutboundSyncMessage>({ donorItemId: 'dlq-2' }), timestamp: new Date('2026-09-20T10:00:01.000Z') };
      await worker.queue({ queue: 'mailchimp-sync-outbound-dlq', messages: [message] } as unknown as MessageBatch<unknown>, env);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]![0]).toBe('https://hooks.slack.test/dlq');
      expect(JSON.parse(fetchSpy.mock.calls[0]![1].body).text).toContain('dlq-2');
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it('routes the inbound DLQ to the dead-letter consumer, which marks the pending row and acks', async () => {
    const env = fakeEnv();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await testEnv.DB.prepare(
        `INSERT INTO pending_inbound_syncs (email, status, error, received_at) VALUES ('dlq@example.com', 'failed', 'monday down', '2026-09-20T10:00:00.000Z')`,
      ).run();
      const message = { ...fakeMessage<InboundSyncMessage>({ email: 'dlq@example.com' }), timestamp: new Date('2026-09-20T10:00:01.000Z') };
      const batch = { queue: 'mailchimp-sync-inbound-dlq', messages: [message] } as unknown as MessageBatch<unknown>;

      await expect(worker.queue(batch, env)).resolves.toBeUndefined();

      expect(message.ack).toHaveBeenCalled();
      const row = await testEnv.DB.prepare(`SELECT error FROM pending_inbound_syncs WHERE email = 'dlq@example.com'`).first();
      expect(row).toEqual({ error: 'dead-lettered after retries: monday down' });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('scheduled', () => {
  it('awaits the reconcile run, so its outcome is logged before the handler resolves', async () => {
    const env = fakeEnv();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    // scheduled() awaits the run: an awaited handler gets the full 15 minutes, while work left in
    // ctx.waitUntil is only promised 30 seconds. The placeholder config/svbc.json has no Campaigns
    // board, so the run's one outcome line is the skip.
    await expect(worker.scheduled({} as ScheduledEvent, env)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('mailchimp-sync reconcile: no Campaigns board configured (monday.campaignsBoardId is null); skipping');
    log.mockRestore();
  });

  it('scheduled dispatches on event.cron', async () => {
    const env = fakeEnv();
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const warn = vi.spyOn(console, 'warn').mockImplementation((line: string) => void lines.push(line));
    try {
      // Under hold the consent run's one line is its skip, so nothing reaches Mailchimp or Monday.
      await worker.scheduled({ cron: '5 */6 * * *' } as ScheduledEvent, fakeEnv({ FLAGS: flags('hold') }));
      expect(lines.some((l) => l.includes('skipping the consent run'))).toBe(true);
      expect(lines.some((l) => l.includes('no Campaigns board configured'))).toBe(false);

      // The Journey send log's cron runs neither the consent sync nor the daily work.
      lines.length = 0;
      await worker.scheduled({ cron: '20 * * * *' } as ScheduledEvent, env);
      expect(lines.some((l) => l.includes('no Campaigns board configured') || l.includes('consent'))).toBe(false);

      lines.length = 0;
      await worker.scheduled({ cron: '0 15 * * *' } as ScheduledEvent, env);
      expect(lines.some((l) => l.includes('no Campaigns board configured'))).toBe(true);
      expect(lines.some((l) => l.includes('consent'))).toBe(false);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('scheduled skips a second delivery of the same cron event', async () => {
    const env = fakeEnv({ FLAGS: flags('hold') });
    const event = { cron: '5 */6 * * *', scheduledTime: Date.parse('2026-11-23T12:05:57.341Z') } as ScheduledEvent;
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const warn = vi.spyOn(console, 'warn').mockImplementation((line: string) => void lines.push(line));
    try {
      await worker.scheduled(event, env);
      expect(lines.some((l) => l.includes('skipping the consent run'))).toBe(true);

      lines.length = 0;
      await worker.scheduled(event, env);
      expect(lines.some((l) => l.includes('consent'))).toBe(false);
      expect(lines.some((l) => l.includes('"event":"cron-duplicate-skipped"') && l.includes('"scheduledTime":"2026-11-23T12:05:57.341Z"'))).toBe(true);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('scheduled still runs when the claim cannot be recorded', async () => {
    const broken = { prepare: () => { throw new Error('no such table: cron_runs'); }, batch: async () => { throw new Error('no such table: cron_runs'); } } as unknown as D1Database;
    const event = { cron: '5 */6 * * *', scheduledTime: Date.parse('2026-11-23T18:05:57.341Z') } as ScheduledEvent;
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const warn = vi.spyOn(console, 'warn').mockImplementation((line: string) => void lines.push(line));
    const error = vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
    try {
      await worker.scheduled(event, fakeEnv({ FLAGS: flags('hold'), DB: broken }));
      expect(lines.some((l) => l.includes('could not record the cron claim'))).toBe(true);
      expect(lines.some((l) => l.includes('skipping the consent run'))).toBe(true);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe('request-time config selection', () => {
  it('serves /health under the sandbox environment', async () => {
    const res = await worker.fetch(new Request('https://worker.example/health'), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(res.status).toBe(200);
  });

  it('refuses an unknown ENVIRONMENT value before routing anything', () => {
    // fetch is synchronous up to the config lookup, so the refusal is a synchronous throw — which
    // the Workers runtime turns into a 500 before any route runs.
    expect(() =>
      worker.fetch(new Request('https://worker.example/health'), fakeEnv({ ENVIRONMENT: 'staging' }), {} as ExecutionContext)
    ).toThrow('ENVIRONMENT');
  });

  it('routes the sandbox-suffixed queue names to the same consumers', async () => {
    const emptyBatch = (queue: string) => ({ queue, messages: [], retryAll: vi.fn(), ackAll: vi.fn() }) as unknown as MessageBatch<unknown>;
    await expect(worker.queue(emptyBatch('mailchimp-sync-outbound-sandbox'), fakeEnv({ ENVIRONMENT: 'sandbox' }))).resolves.toBeUndefined();
    await expect(worker.queue(emptyBatch('mailchimp-sync-inbound-sandbox'), fakeEnv({ ENVIRONMENT: 'sandbox' }))).resolves.toBeUndefined();
    await expect(worker.queue(emptyBatch('mailchimp-sync-outbound-sandbox-dlq'), fakeEnv({ ENVIRONMENT: 'sandbox' }))).resolves.toBeUndefined();
    await expect(worker.queue(emptyBatch('mailchimp-sync-inbound-sandbox-dlq'), fakeEnv({ ENVIRONMENT: 'sandbox' }))).resolves.toBeUndefined();
    // "-dlq-sandbox" is not a name this Worker declares — suffix order matters.
    await expect(worker.queue(emptyBatch('mailchimp-sync-outbound-dlq-sandbox'), fakeEnv({ ENVIRONMENT: 'sandbox' }))).rejects.toThrow('unknown queue');
  });
});

describe('Monday token from the monday-auth broker', () => {
  it('builds its Monday client from the MONDAY_AUTH binding when bound', async () => {
    // "Item not found" — the outbound consumer's first Monday read is all this checks.
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ data: { items: [] } }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const auth = { token: vi.fn().mockResolvedValue('brokered') };
      const env = fakeEnv({ MONDAY_API_TOKEN: undefined, MONDAY_AUTH: auth });
      const message = fakeMessage<OutboundSyncMessage>({ donorItemId: '1' });

      await worker.queue({ queue: 'mailchimp-sync-outbound', messages: [message] } as unknown as MessageBatch<unknown>, env);

      expect(auth.token).toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalled();
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>).Authorization).toBe('brokered');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('fetch — stewardship unsubscribe', () => {
  const SECRET = 'test-unsubscribe-secret';
  // config/sandbox.json's stewardship.columns.memberEmailsOff.
  const MEMBER_EMAILS_OFF = 'boolean_mm9knsht';
  const oneClick = (token: string) => new Request(`https://worker.example/stewardship/unsubscribe?t=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });

  it('serves the confirm page in the sandbox, where stewardship is configured', async () => {
    const token = await unsubscribeToken(SECRET, '42');
    const res = await worker.fetch(new Request(`https://worker.example/stewardship/unsubscribe?t=${token}`), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<form method="post"');
  });

  it('is mounted in production', async () => {
    const token = await unsubscribeToken(SECRET, '42');
    const res = await worker.fetch(new Request(`https://worker.example/stewardship/unsubscribe?t=${token}`), fakeEnv(), {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<form method="post"');
  });

  it('stays mounted with stewardship.send false, so delivered links keep working', async () => {
    const config = validateConfig(sandboxConfig);
    const off = { ...config, stewardship: { ...config.stewardship!, send: false } };
    const app = stewardshipUnsubscribeApp(off, fakeEnv({ ENVIRONMENT: 'sandbox' }));
    expect(app).not.toBeNull();
    const token = await unsubscribeToken(SECRET, '42');
    const res = await app!.fetch(new Request(`https://worker.example/stewardship/unsubscribe?t=${token}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<form method="post"');
    expect(stewardshipUnsubscribeApp({ ...config, stewardship: null }, fakeEnv({ ENVIRONMENT: 'sandbox' }))).toBeNull();
  });

  it('is rate-limited by REQUEST_RATE_LIMITER', async () => {
    const limiter = { limit: vi.fn(async () => ({ success: false })) } as unknown as Env['REQUEST_RATE_LIMITER'];
    const token = await unsubscribeToken(SECRET, '42');
    const res = await worker.fetch(oneClick(token), fakeEnv({ ENVIRONMENT: 'sandbox', REQUEST_RATE_LIMITER: limiter }), {} as ExecutionContext);
    expect(res.status).toBe(429);
  });

  it('ticks Member Emails Off on Monday for a one-click POST', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ data: { change_multiple_column_values: { id: '42' } } }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const res = await worker.fetch(oneClick(await unsubscribeToken(SECRET, '42')), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as { variables: { i: string; v: string } };
      expect(body.variables.i).toBe('42');
      expect(JSON.parse(body.variables.v)).toEqual({ [MEMBER_EMAILS_OFF]: { checked: 'true' } });
      const row = await testEnv.DB.prepare('SELECT applied_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('42').first<{ applied_at: string | null }>();
      expect(row?.applied_at).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });

  it('serves the staff page and each email preview, with no personal data and noindex', async () => {
    const index = await worker.fetch(new Request('https://email.example.org/stewardship/emails'), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(index.status).toBe(200);
    expect(index.headers.get('X-Robots-Tag')).toBe('noindex');
    const html = await index.text();
    for (const name of ['Welcome: day after', 'Welcome: 3 weeks', 'Renewal: 3 weeks before', 'Renewal: 1 week before', 'Renewal: day of', 'Lapsed: 1 week after']) expect(html).toContain(name);
    // The lapsed email's rule and preview line, worded from the sandbox config.
    expect(html).toContain("7 days after Member Until, to people whose Membership Status is Lapsed, who aren't Lifetime");
    expect(html).toContain('once per membership term. If late, it can still go up to 60 days after Member Until. Only for a Member Until on or after 2026-11-20.');
    expect(html).toContain('Your SVBC membership ended on [Member Until]. Renew today');
    const preview = await worker.fetch(new Request('https://email.example.org/stewardship/emails/renewal-day-of'), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain('Dear Jordan,');
    const lapsedPreview = await worker.fetch(new Request('https://email.example.org/stewardship/emails/lapsed'), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(await lapsedPreview.text()).toContain('ended on <strong>Nov 20, 2026</strong>');
    const missing = await worker.fetch(new Request('https://email.example.org/stewardship/emails/nope'), fakeEnv({ ENVIRONMENT: 'sandbox' }), {} as ExecutionContext);
    expect(missing.status).toBe(404);
  });

  it('saves the opt-out in D1 and answers unsubscribed, with no Monday call, while the write switch is on hold', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await worker.fetch(oneClick(await unsubscribeToken(SECRET, '4242')), fakeEnv({ ENVIRONMENT: 'sandbox', FLAGS: flags('hold') }), {} as ExecutionContext);
      expect(res.status).toBe(200);
      expect(fetchMock).not.toHaveBeenCalled();
      const row = await testEnv.DB.prepare('SELECT applied_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('4242').first<{ applied_at: string | null }>();
      expect(row).toEqual({ applied_at: null });
    } finally {
      vi.unstubAllGlobals();
      warn.mockRestore();
    }
  });
});

describe('MemberEmails entrypoint (memberEmailsApi)', () => {
  const SECRET = 'test-unsubscribe-secret';
  const sandbox = () => memberEmailsApi(validateConfig(sandboxConfig), fakeEnv({ ENVIRONMENT: 'sandbox' }));

  it('verify returns the item id of a token the unsubscribe links carry', async () => {
    expect(await sandbox().verify(await unsubscribeToken(SECRET, '42'))).toBe('42');
  });

  it('verify is null for an altered token, another secret, or no secret', async () => {
    const token = await unsubscribeToken(SECRET, '42');
    expect(await sandbox().verify(`43${token.slice(2)}`)).toBeNull();
    expect(await sandbox().verify(await unsubscribeToken('other', '42'))).toBeNull();
    const noSecret = memberEmailsApi(validateConfig(sandboxConfig), fakeEnv({ ENVIRONMENT: 'sandbox', STEWARDSHIP_UNSUBSCRIBE_SECRET: '' }));
    expect(await noSecret.verify(token)).toBeNull();
  });

  it('verify is null, and the rest refuse, when stewardship is not configured', async () => {
    const config = validateConfig(sandboxConfig);
    const api = memberEmailsApi({ ...config, stewardship: null }, fakeEnv({ ENVIRONMENT: 'sandbox' }));
    expect(await api.verify(await unsubscribeToken(SECRET, '42'))).toBeNull();
    await expect(api.state('42')).rejects.toThrow('not configured');
    await expect(api.turnOff('42', null, 'link')).rejects.toThrow('not configured');
    await expect(api.turnOn('42')).rejects.toThrow('not configured');
  });

  it.each(['abc', '', '4 2', '42; DROP', '1'.repeat(21)])('refuses %j as an item id', async (id) => {
    await expect(sandbox().state(id)).rejects.toThrow('item id');
    await expect(sandbox().turnOff(id, null, 'link')).rejects.toThrow('item id');
    await expect(sandbox().turnOn(id)).rejects.toThrow('item id');
  });

  it('turnOff under hold saves the opt-out with its stage and source, and state then reads off', async () => {
    await testEnv.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
    const api = memberEmailsApi(validateConfig(sandboxConfig), fakeEnv({ ENVIRONMENT: 'sandbox', FLAGS: flags('hold') }));
    expect(await api.turnOff('4242', STEWARDSHIP_STAGES[0]!.slug, 'portal')).toBe('saved');
    const row = await testEnv.DB.prepare('SELECT stage, source, applied_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('4242').first();
    expect(row).toEqual({ stage: STEWARDSHIP_STAGES[0]!.key, source: 'portal', applied_at: null });
    expect(await api.state('4242')).toEqual({ off: true });
    expect(await api.turnOn('4242')).toBe('held');
  });

  it('an unknown stage slug is recorded as no stage', async () => {
    await testEnv.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
    const api = memberEmailsApi(validateConfig(sandboxConfig), fakeEnv({ ENVIRONMENT: 'sandbox', FLAGS: flags('hold') }));
    await api.turnOff('4243', 'not-an-email', 'link');
    expect(await testEnv.DB.prepare('SELECT stage, source FROM stewardship_unsubscribes WHERE item_id = ?1').bind('4243').first()).toEqual({ stage: null, source: 'link' });
  });
});

describe('memberEmailsApi: reading the setting does not keep a page waiting', () => {
  it('asks Monday once, with no retry', async () => {
    await testEnv.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const api = memberEmailsApi(validateConfig(sandboxConfig), fakeEnv({ ENVIRONMENT: 'sandbox' }));
      await expect(api.state('4244')).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
