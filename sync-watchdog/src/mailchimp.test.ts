import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { LAST_COUNT_KEY, mailchimpSubjects, type MailchimpUsage, type UsageSource } from './mailchimp';
import type { MailchimpWatch } from './config';

const NOW = new Date('2026-11-30T23:40:00Z');
const HOUR_AGO = '2026-11-30T22:40:00.000Z';

const LEGACY: MailchimpWatch = {
  plan: 'Legacy Monthly 29,501–31,000',
  basis: 'subscribed',
  limit: 31_000,
  warnPercent: 90,
  jumpPerRun: 1_000,
  monthlySendLimit: null,
  sendWarnPercent: 80,
  notify: [],
};
const STANDARD: MailchimpWatch = { ...LEGACY, plan: 'Standard 25,000', basis: 'contacts', limit: 25_000, monthlySendLimit: 300_000 };

const usage = (over: Partial<MailchimpUsage> = {}): MailchimpUsage => ({
  subscribed: 22_933,
  contacts: 23_084,
  audiences: 11,
  sendsThisMonth: 140_000,
  monthStart: '2026-11-01T00:00:00.000Z',
  readAt: NOW.toISOString(),
  ...over,
});
const source = (u: MailchimpUsage): UsageSource => ({ usage: async () => u });
const healthOf = (results: Awaited<ReturnType<typeof mailchimpSubjects>>, subject: string) => results.find((r) => r.subject === subject)?.health;

beforeEach(async () => {
  await env.STATE.delete(LAST_COUNT_KEY);
});

describe('mailchimpSubjects', () => {
  it('does nothing without a mailchimp config', async () => {
    expect(await mailchimpSubjects(undefined, source(usage()), env.STATE, NOW)).toEqual([]);
  });

  it('is healthy below the threshold, and has no sends subject on a plan without a send limit', async () => {
    const results = await mailchimpSubjects(LEGACY, source(usage()), env.STATE, NOW);
    expect(results.map((r) => r.subject)).toEqual(['mailchimp:contacts', 'mailchimp:jump']);
    expect(results.every((r) => r.health !== 'check-failed' && r.health.ok)).toBe(true);
  });

  it('counts subscribed contacts on Legacy and all contacts on the current plans', async () => {
    // 27,900 is 90% of 31,000; 22,500 is 90% of 25,000.
    const legacy = await mailchimpSubjects(LEGACY, source(usage({ subscribed: 27_900, contacts: 10 })), env.STATE, NOW);
    expect(healthOf(legacy, 'mailchimp:contacts')).toEqual({
      ok: false,
      detail: '27,900 subscribed contacts, 90% of the 31,000 on Legacy Monthly 29,501–31,000 (alerts from 90%)',
    });
    const standard = await mailchimpSubjects(STANDARD, source(usage({ subscribed: 10, contacts: 23_084 })), env.STATE, NOW);
    expect(healthOf(standard, 'mailchimp:contacts')).toEqual({
      ok: false,
      detail: '23,084 contacts, 92% of the 25,000 on Standard 25,000 (alerts from 90%)',
    });
  });

  it('flags a rise of more than jumpPerRun since the previous run, and remembers the count', async () => {
    await env.STATE.put(LAST_COUNT_KEY, JSON.stringify({ count: 22_980, at: HOUR_AGO }));
    const results = await mailchimpSubjects(LEGACY, source(usage({ subscribed: 30_169 })), env.STATE, NOW);
    expect(healthOf(results, 'mailchimp:jump')).toEqual({
      ok: false,
      detail: 'subscribed contacts rose by 7,189 in an hour (22,980 to 30,169); check for an import or bulk resubscribe',
    });
    expect(JSON.parse((await env.STATE.get(LAST_COUNT_KEY))!)).toEqual({ count: 30_169, at: NOW.toISOString() });
  });

  it('allows a rise of exactly jumpPerRun, and any fall', async () => {
    await env.STATE.put(LAST_COUNT_KEY, JSON.stringify({ count: 21_933, at: HOUR_AGO }));
    expect(healthOf(await mailchimpSubjects(LEGACY, source(usage()), env.STATE, NOW), 'mailchimp:jump')).toEqual({ ok: true });
    await env.STATE.put(LAST_COUNT_KEY, JSON.stringify({ count: 30_000, at: HOUR_AGO }));
    expect(healthOf(await mailchimpSubjects(LEGACY, source(usage()), env.STATE, NOW), 'mailchimp:jump')).toEqual({ ok: true });
  });

  it('does not compare against a reading more than two hours old', async () => {
    await env.STATE.put(LAST_COUNT_KEY, JSON.stringify({ count: 10_000, at: '2026-11-30T20:00:00.000Z' }));
    expect(healthOf(await mailchimpSubjects(LEGACY, source(usage()), env.STATE, NOW), 'mailchimp:jump')).toEqual({ ok: true });
  });

  it('flags monthly sends at sendWarnPercent of the plan’s limit', async () => {
    const results = await mailchimpSubjects(STANDARD, source(usage({ contacts: 1, sendsThisMonth: 240_000 })), env.STATE, NOW);
    expect(healthOf(results, 'mailchimp:sends')).toEqual({
      ok: false,
      detail: '240,000 campaign emails sent this month, 80% of the 300,000 limit (alerts from 80%)',
    });
    const fine = await mailchimpSubjects(STANDARD, source(usage({ contacts: 1, sendsThisMonth: 239_999 })), env.STATE, NOW);
    expect(healthOf(fine, 'mailchimp:sends')).toEqual({ ok: true });
  });

  it('marks every subject check-failed when usage cannot be read, and keeps the last count', async () => {
    await env.STATE.put(LAST_COUNT_KEY, JSON.stringify({ count: 22_980, at: HOUR_AGO }));
    const failing: UsageSource = { usage: async () => Promise.reject(new Error('Mailchimp GET /lists failed: HTTP 503')) };
    const results = await mailchimpSubjects(STANDARD, failing, env.STATE, NOW);
    expect(results).toEqual(
      ['mailchimp:contacts', 'mailchimp:jump', 'mailchimp:sends'].map((subject) => ({
        subject,
        health: 'check-failed',
        error: 'Mailchimp GET /lists failed: HTTP 503',
      })),
    );
    expect(JSON.parse((await env.STATE.get(LAST_COUNT_KEY))!).count).toBe(22_980);
  });

  it('reports a missing binding as check-failed', async () => {
    const results = await mailchimpSubjects(LEGACY, undefined, env.STATE, NOW);
    expect(results.map((r) => r.health)).toEqual(['check-failed', 'check-failed']);
    expect(results[0]!.error).toMatch(/MAILCHIMP_USAGE/);
  });
});
