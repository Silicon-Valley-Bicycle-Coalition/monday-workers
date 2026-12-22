import { describe, it, expect } from 'vitest';
import production from '../config/svbc.json';
import sandbox from '../config/sandbox.json';
import { validateConfig } from './config';

const base = () => JSON.parse(JSON.stringify(production)) as Record<string, any>;

describe('validateConfig', () => {
  it('accepts both shipped configs', () => {
    expect(() => validateConfig(production)).not.toThrow();
    expect(() => validateConfig(sandbox)).not.toThrow();
  });

  it('accepts a donationForm with only a name, and rejects a token in config', () => {
    const c = base();
    c.donationForm = { name: 'enter-a-gift' };
    expect(() => validateConfig(c)).not.toThrow();
    c.donationForm = { name: 'enter-a-gift', token: 'f'.repeat(32) };
    expect(() => validateConfig(c)).toThrow(/DONATION_FORM_TOKEN/);
    c.donationForm = { name: 'Enter a gift' };
    expect(() => validateConfig(c)).toThrow(/donationForm.name/);
  });

  it('rejects a heartbeat for a notLive worker', () => {
    const c = base();
    c.heartbeats = [{ subject: 'dtd-sync:weekly', key: 'dtd-sync:weekly-done', maxAgeHours: 192 }];
    expect(() => validateConfig(c)).not.toThrow();
    delete c.watched['dtd-sync'];
    c.notLive['dtd-sync'] = 'not deployed to production';
    expect(() => validateConfig(c)).toThrow(/dtd-sync is in notLive/);
  });

  it('rejects a missing accountId', () => {
    const c = base();
    delete c.accountId;
    expect(() => validateConfig(c)).toThrow(/accountId/);
  });

  it('rejects a missing selfScript', () => {
    const c = base();
    delete c.selfScript;
    expect(() => validateConfig(c)).toThrow(/selfScript/);
  });

  it("rejects a cron expression the matcher can't read", () => {
    const c = base();
    c.watched['funraise-sync'].crons[0].cron = '0 18 * * 6L';
    expect(() => validateConfig(c)).toThrow(/6L/);
  });

  it('rejects a non-positive maxGapHours', () => {
    const c = base();
    c.watched['funraise-sync'].crons[0].maxGapHours = 0;
    expect(() => validateConfig(c)).toThrow(/maxGapHours/);
  });

  it('rejects an expectedWrites outside on|off|null', () => {
    const c = base();
    c.watched['funraise-sync'].expectedWrites = 'hold';
    expect(() => validateConfig(c)).toThrow(/expectedWrites/);
  });

  it('rejects a Worker in both watched and notLive', () => {
    const c = base();
    c.notLive['funraise-sync'] = 'x';
    expect(() => validateConfig(c)).toThrow(/both/);
  });

  it('rejects a domains block without a zone, a script, or a pending reason', () => {
    const noZone = base();
    delete noZone.domains.zone;
    expect(() => validateConfig(noZone)).toThrow(/domains.zone/);
    const noScript = base();
    noScript.domains.customDomains['member.bikesiliconvalley.org'] = '';
    expect(() => validateConfig(noScript)).toThrow(/member.bikesiliconvalley.org/);
    const noReason = base();
    noReason.domains.pending['new.sandbox.bikesiliconvalley.org'] = { script: 'svbc-new-sandbox', reason: '' };
    expect(() => validateConfig(noReason)).toThrow(/reason/);
    const both = base();
    both.domains.pending['member.bikesiliconvalley.org'] = { script: 'svbc-member-portal', reason: 'x' };
    expect(() => validateConfig(both)).toThrow(/both customDomains and pending/);
  });

  it('rejects a mailchimp block with a bad basis, limit, percent or send limit', () => {
    const basis = base();
    basis.mailchimp.basis = 'cleaned';
    expect(() => validateConfig(basis)).toThrow(/mailchimp.basis/);
    const limit = base();
    limit.mailchimp.limit = 0;
    expect(() => validateConfig(limit)).toThrow(/mailchimp.limit/);
    const percent = base();
    percent.mailchimp.warnPercent = 120;
    expect(() => validateConfig(percent)).toThrow(/mailchimp.warnPercent/);
    const sends = base();
    sends.mailchimp.monthlySendLimit = -1;
    expect(() => validateConfig(sends)).toThrow(/monthlySendLimit/);
    const plan = base();
    plan.mailchimp.plan = '';
    expect(() => validateConfig(plan)).toThrow(/mailchimp.plan/);
  });

  it('mailchimp.contactsRemindEveryDays is optional, and must be a positive number', () => {
    const c = base();
    delete c.mailchimp.contactsRemindEveryDays;
    expect(() => validateConfig(c)).not.toThrow();
    for (const days of [0, -7, '7', null]) {
      c.mailchimp.contactsRemindEveryDays = days;
      expect(() => validateConfig(c)).toThrow(/contactsRemindEveryDays/);
    }
  });

  it('requires mailchimp.notify to hold Slack user ids, not names or emails', () => {
    for (const notify of [undefined, 'U067Q6LT8AW', ['deanna'], ['@deanna'], ['a@b.org']]) {
      const c = base();
      c.mailchimp.notify = notify;
      expect(() => validateConfig(c)).toThrow(/mailchimp.notify/);
    }
    const none = base();
    none.mailchimp.notify = [];
    expect(() => validateConfig(none)).not.toThrow();
  });

  it('accepts a send limit for the current plans', () => {
    const c = base();
    Object.assign(c.mailchimp, { basis: 'contacts', limit: 25000, monthlySendLimit: 300000 });
    expect(() => validateConfig(c)).not.toThrow();
  });

  it('a config without domains is valid (the sandbox has none)', () => {
    const c = base();
    delete c.domains;
    expect(() => validateConfig(c)).not.toThrow();
  });
});
