import { describe, it, expect, vi, afterEach } from 'vitest';
import { recordNewsletterOptIn, type NewsletterSink } from './newsletterOptIn';
import { testConfig } from '../test/testConfig';
import type { EventbriteAttendee } from '../eventbrite/client';
import type { AttendeeRow, EventbriteSyncConfig } from '../types';
import type { ProcessBatchDeps } from './processBatch';

const QUESTION = 'Send me SVBC news by email';

function attendee(overrides: Partial<EventbriteAttendee> = {}): EventbriteAttendee {
  return {
    id: 'a1', event_id: '9001', created: '2026-12-02T20:00:00Z', cancelled: false, refunded: false,
    profile: { name: 'Pat Rider', email: ' pat@example.com ' },
    answers: [{ question_id: '40', question: QUESTION, type: 'checkbox', answer: 'Yes' }],
    ...overrides,
  };
}

function row(overrides: Partial<AttendeeRow> = {}): AttendeeRow {
  return {
    attendeeId: 'a1', eventId: '9001', mondayItemId: null, matchedPersonItemId: null, status: 'queued', lastAction: 'attendee.updated',
    error: null, deliveries: 1, receivedAt: '2026-12-02T20:00:01Z', writtenAt: null,
    ...overrides,
  };
}

function optInConfig(overrides: Partial<EventbriteSyncConfig['newsletterOptIn']> = {}): EventbriteSyncConfig {
  return { ...testConfig(), newsletterOptIn: { enabled: true, questions: [QUESTION], yesAnswers: ['Yes'], ...overrides } };
}

function setup(opts: { sink?: NewsletterSink | null; config?: EventbriteSyncConfig } = {}) {
  const sink = opts.sink === undefined ? { setEmailPreference: vi.fn().mockResolvedValue('pending') } : opts.sink;
  const deps = { config: opts.config ?? optInConfig(), newsletter: sink } as unknown as ProcessBatchDeps;
  return { deps, sink };
}

afterEach(() => vi.restoreAllMocks());

describe('recordNewsletterOptIn', () => {
  it("asks mailchimp-sync to opt the attendee's own address in, keyed to the attendee", async () => {
    const { deps, sink } = setup();
    await recordNewsletterOptIn(attendee(), row(), deps);
    expect(sink!.setEmailPreference).toHaveBeenCalledExactlyOnceWith('pat@example.com', false, 'eventbrite:a1');
  });

  it('does nothing without a binding', async () => {
    const { deps } = setup({ sink: null });
    await expect(recordNewsletterOptIn(attendee(), row(), deps)).resolves.toBeUndefined();
    const missing = { ...deps } as Partial<ProcessBatchDeps>;
    delete missing.newsletter;
    await expect(recordNewsletterOptIn(attendee(), row(), missing as ProcessBatchDeps)).resolves.toBeUndefined();
  });

  it('does nothing while config.newsletterOptIn.enabled is false', async () => {
    const { deps, sink } = setup({ config: optInConfig({ enabled: false }) });
    await recordNewsletterOptIn(attendee(), row(), deps);
    expect(sink!.setEmailPreference).not.toHaveBeenCalled();
  });

  it('does nothing when the attendee did not say yes', async () => {
    const { deps, sink } = setup();
    await recordNewsletterOptIn(attendee({ answers: [{ question_id: '40', question: QUESTION, type: 'checkbox', answer: '' }] }), row(), deps);
    await recordNewsletterOptIn(attendee({ answers: [] }), row(), deps);
    expect(sink!.setEmailPreference).not.toHaveBeenCalled();
  });

  it('asks only the first time an attendee is written, so a later update never re-sends a confirm email', async () => {
    const { deps, sink } = setup();
    await recordNewsletterOptIn(attendee(), row({ writtenAt: '2026-12-02T20:00:05Z' }), deps);
    expect(sink!.setEmailPreference).not.toHaveBeenCalled();
  });

  it('skips a cancelled or refunded attendee', async () => {
    const { deps, sink } = setup();
    await recordNewsletterOptIn(attendee({ cancelled: true }), row(), deps);
    await recordNewsletterOptIn(attendee({ refunded: true }), row(), deps);
    expect(sink!.setEmailPreference).not.toHaveBeenCalled();
  });

  it('skips a placeholder attendee, who has no address of their own', async () => {
    const { deps, sink } = setup();
    await recordNewsletterOptIn(attendee({ profile: { name: 'Info Requested', email: 'Info Requested' } }), row(), deps);
    expect(sink!.setEmailPreference).not.toHaveBeenCalled();
  });

  it('lets a failure through, so the queue retries the attendee', async () => {
    const sink = { setEmailPreference: vi.fn().mockRejectedValue(new Error('mailchimp-sync writes are hold; retry later')) };
    const { deps } = setup({ sink });
    await expect(recordNewsletterOptIn(attendee(), row(), deps)).rejects.toThrow('writes are hold');
  });

  it('logs the outcome without the address', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { deps } = setup();
    await recordNewsletterOptIn(attendee(), row(), deps);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((line) => line.includes('a1') && line.includes('pending'))).toBe(true);
    expect(lines.join('\n')).not.toContain('pat@example.com');
  });
});
