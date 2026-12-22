import { describe, it, expect, vi } from 'vitest';
import { runPortalReadyEmails, type RunPortalReadyDeps } from './runPortalReadyEmails';
import type { PortalReadySendStatus, PortalReadySendStore } from '../db/portalReadySends';
import type { DonorContactInfo } from '../types';

const NOW = new Date('2027-02-01T17:00:00.000Z');

function memoryStore(initial: Record<string, PortalReadySendStatus> = {}): PortalReadySendStore & { rows: Map<string, PortalReadySendStatus> } {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    listPersonItemIds: async () => new Set(rows.keys()),
    claim: async (id) => {
      if (rows.has(id)) return false;
      rows.set(id, 'sending');
      return true;
    },
    release: async (id) => {
      if (rows.get(id) === 'sending') rows.delete(id);
    },
    markSent: async (id) => void rows.set(id, 'sent'),
    markSkipped: async (id) => void rows.set(id, 'skipped'),
    getStatus: async (id) => rows.get(id) ?? null,
  };
}

function contact(id: string, patch: Partial<DonorContactInfo> = {}): DonorContactInfo {
  return {
    id,
    name: `Person ${id}`,
    email: `${id}@example.org`,
    address: '',
    phone: '',
    preferredLanguage: '',
    employer: '',
    emailOptOut: false,
    smsOptOut: false,
    doNotMail: false,
    ...patch,
  };
}

function deps(overrides: Partial<RunPortalReadyDeps> & { pending?: string[]; contacts?: Record<string, Partial<DonorContactInfo>> } = {}) {
  const store = (overrides.store as ReturnType<typeof memoryStore>) ?? memoryStore();
  const emailSender = { sendPortalReadyEmail: vi.fn().mockResolvedValue(undefined) };
  const monday = {
    findPeopleIdsByMembershipStatus: vi.fn().mockResolvedValue(overrides.pending ?? ['1', '2']),
    getDonorContactInfo: vi.fn().mockImplementation(async (id: string) => contact(id, overrides.contacts?.[id])),
  };
  const d: RunPortalReadyDeps = {
    monday,
    store,
    emailSender,
    config: { portalReadyEmail: { maxPerRun: 50 }, auth: { portalBaseUrl: 'https://member.example.org' } as RunPortalReadyDeps['config']['auth'] },
    now: () => NOW,
    mode: 'on',
    ...overrides,
  };
  return { d, store, emailSender, monday };
}

describe('runPortalReadyEmails', () => {
  it('emails each Pending person once, to the Volunteering tab in their language', async () => {
    const { d, store, emailSender, monday } = deps({ contacts: { '2': { preferredLanguage: 'Spanish' } } });

    const result = await runPortalReadyEmails(d);

    expect(monday.findPeopleIdsByMembershipStatus).toHaveBeenCalledWith('Pending');
    expect(result).toEqual({ kind: 'ran', dryRun: false, pending: 2, alreadyHandled: 0, sent: 2, skipped: 0, failed: 0, deferred: 0 });
    expect(emailSender.sendPortalReadyEmail).toHaveBeenCalledWith({
      to: '1@example.org',
      name: 'Person 1',
      portalUrl: 'https://member.example.org/en/portal/volunteering',
      locale: 'en',
    });
    expect(emailSender.sendPortalReadyEmail.mock.calls[1]![0]).toMatchObject({ locale: 'es', portalUrl: 'https://member.example.org/es/portal/volunteering' });
    expect([...store.rows]).toEqual([['1', 'sent'], ['2', 'sent']]);

    // The next day's run finds both already handled.
    const again = await runPortalReadyEmails(d);
    expect(again).toMatchObject({ kind: 'ran', alreadyHandled: 2, sent: 0 });
    expect(emailSender.sendPortalReadyEmail).toHaveBeenCalledTimes(2);
  });

  it('skips for good a person with no usable address, who unsubscribed, or whose address bounced', async () => {
    const { d, store, emailSender } = deps({
      pending: ['1', '2', '3', '4'],
      contacts: { '1': { email: '' }, '2': { emailConsentLabel: 'Unsubscribed' }, '3': { emailConsentLabel: 'Cleaned' } },
    });

    const result = await runPortalReadyEmails(d);

    expect(result).toMatchObject({ sent: 1, skipped: 3 });
    expect(emailSender.sendPortalReadyEmail).toHaveBeenCalledTimes(1);
    expect(store.rows.get('1')).toBe('skipped');
    expect(store.rows.get('2')).toBe('skipped');
    expect(store.rows.get('3')).toBe('skipped');
    expect(store.rows.get('4')).toBe('sent');
  });

  it('still welcomes a person who is not on the newsletter (blank, Not in Mailchimp)', async () => {
    // emailOptOut reads "not Subscribed" as opted out, so it can't decide this email.
    const { d, emailSender } = deps({
      pending: ['1', '2'],
      contacts: { '1': { emailConsentLabel: '', emailOptOut: true }, '2': { emailConsentLabel: 'Not in Mailchimp', emailOptOut: true } },
    });
    expect(await runPortalReadyEmails(d)).toMatchObject({ sent: 2, skipped: 0 });
    expect(emailSender.sendPortalReadyEmail).toHaveBeenCalledTimes(2);
  });

  it('hands a failed send back for the next run', async () => {
    const { d, store, emailSender } = deps({ pending: ['1'] });
    emailSender.sendPortalReadyEmail.mockRejectedValueOnce(new Error('binding down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await runPortalReadyEmails(d)).toMatchObject({ sent: 0, failed: 1 });
    expect(store.rows.has('1')).toBe(false);

    expect(await runPortalReadyEmails(d)).toMatchObject({ sent: 1, failed: 0 });
    errors.mockRestore();
  });

  it('caps the sends per run and leaves the rest for later', async () => {
    const { d } = deps({ pending: ['1', '2', '3'] });
    d.config = { ...d.config, portalReadyEmail: { maxPerRun: 2 } };
    expect(await runPortalReadyEmails(d)).toMatchObject({ sent: 2, deferred: 1 });
    expect(await runPortalReadyEmails(d)).toMatchObject({ sent: 1, alreadyHandled: 2, deferred: 0 });
  });

  it('only counts in a dry run (write switch off): no email, no row', async () => {
    const { d, store, emailSender } = deps({ mode: 'off', contacts: { '2': { email: '' } } });
    expect(await runPortalReadyEmails(d)).toMatchObject({ kind: 'ran', dryRun: true, sent: 1, skipped: 1 });
    expect(emailSender.sendPortalReadyEmail).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });

  it('does nothing on hold, or when the config is absent', async () => {
    const hold = deps({ mode: 'hold' });
    expect(await runPortalReadyEmails(hold.d)).toEqual({ kind: 'skipped', reason: 'write-switch' });
    expect(hold.monday.findPeopleIdsByMembershipStatus).not.toHaveBeenCalled();

    const off = deps();
    off.d.config = { auth: off.d.config.auth };
    expect(await runPortalReadyEmails(off.d)).toEqual({ kind: 'skipped', reason: 'unconfigured' });
    expect(off.monday.findPeopleIdsByMembershipStatus).not.toHaveBeenCalled();
  });

  it('reports a Monday failure instead of throwing', async () => {
    const { d, monday } = deps();
    monday.findPeopleIdsByMembershipStatus.mockRejectedValueOnce(new Error('monday 500'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runPortalReadyEmails(d)).toEqual({ kind: 'error', message: 'monday 500' });
    errors.mockRestore();
  });
});
