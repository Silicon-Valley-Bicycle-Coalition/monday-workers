import { describe, it, expect } from 'vitest';
import { infoDoorView, loadInfoDoor, type InfoDoorData } from './info';
import { vi } from 'vitest';
import { t } from '../i18n/t';
import { escapeHtml } from '../views';

const jane = {
  id: 'donor-1',
  name: 'Jane Donor',
  emails: [
    { address: 'jane@example.org', kind: 'personal' as const, label: 'verified' as const },
    { address: 'home@example.org', kind: 'household' as const, label: 'bounced' as const },
  ],
};
const contact = {
  id: 'donor-1',
  name: 'Jane Donor',
  email: 'jane@example.org',
  address: '1 Old St',
  phone: '555-0100',
  preferredLanguage: '',
  employer: '',
  emailOptOut: false,
  smsOptOut: null,
  doNotMail: null,
};

function data(overrides: Partial<InfoDoorData> = {}): InfoDoorData {
  return {
    memberEmails: null,
    form: { donors: [contact], prefFields: ['emailOptOut'], employerField: 'off' },
    people: [jane],
    household: false,
    emailsHidden: false,
    unavailableCount: 0,
    ...overrides,
  };
}

describe('infoDoorView', () => {
  it("opens a change-request dialog for ?change=<id> (the first person's for any other value) or a preselected employer field", () => {
    expect(infoDoorView(data(), 'en')).not.toContain('data-open-on-load');
    expect(infoDoorView(data(), 'en', { change: 'donor-1' })).toContain('data-open-on-load');
    expect(infoDoorView(data(), 'en', { change: '1' })).toContain('data-open-on-load');
    const employer = data({ form: { donors: [contact], prefFields: [], employerField: 'preselected' } });
    expect(infoDoorView(employer, 'en')).toContain('data-open-on-load');
  });

  it("prefills the change form's email with the person's own Personal Email shown on the tab", () => {
    expect(infoDoorView(data(), 'en')).toContain('<input name="email" value="jane@example.org"');
    expect(infoDoorView(data({ emailsHidden: true, people: [{ ...jane, emails: [] }] }), 'en')).toContain('<input name="email" value=""');
  });

  it('ends with the card code section it is given', () => {
    const html = infoDoorView(data(), 'en', { cardCodes: '<section id="card-codes"></section>' });
    expect(html.indexOf(t('en', 'info.emailsHeading'))).toBeLessThan(html.indexOf('id="card-codes"'));
    expect(infoDoorView(data(), 'en')).not.toContain('card-codes');
  });

  it('frames the change form and preferences, then the address list, under the door title', () => {
    const html = infoDoorView(data(), 'en');
    expect(html).toContain(`<h1 class="visually-hidden">${escapeHtml(t('en', 'tabs.profile'))}</h1>`);
    expect(html).toContain('1 Old St');
    expect(html).toContain('action="/en/portal/change-request/preferences"');
    expect(html.indexOf('action="/en/portal/change-request"')).toBeLessThan(html.indexOf('class="email-list"'));
  });

  it('labels each address with its kind and status as text', () => {
    const html = infoDoorView(data(), 'en');
    expect(html).toContain('jane@example.org');
    expect(html).toContain(`<span class="email-kind">${t('en', 'info.kindPersonal')}</span>`);
    expect(html).toContain(`<span class="email-kind">${t('en', 'info.kindHousehold')}</span>`);
    expect(html).toContain(`<button type="button" class="email-label email-label-verified" aria-describedby="email-tip-0">${t('en', 'info.labelVerified')}<span class="email-tip" role="tooltip" id="email-tip-0">${escapeHtml(t('en', 'info.hintVerified'))}</span></button>`);
    expect(html).toContain(`<button type="button" class="email-label email-label-bounced" aria-describedby="email-tip-1">${t('en', 'info.labelBounced')}<span class="email-tip" role="tooltip" id="email-tip-1">`);
    expect(html).toContain(escapeHtml(t('en', 'info.hintBounced')));
    // The hints replaced the paragraph that explained every label at once.
    expect(html).not.toContain('email-legend');
  });

  it("leaves the current-details list without anyone's email: the address list is the one place addresses show", () => {
    const html = infoDoorView(data({ people: [{ ...jane, emails: [] }] }), 'en');
    expect(html).not.toContain('jane@example.org');
    expect(html).toContain(escapeHtml(t('en', 'info.emailsNone')));
  });

  it('shows the one-line note for a household session that hides addresses', () => {
    const html = infoDoorView(data({ household: true, emailsHidden: true, people: [{ ...jane, emails: [] }, { id: 'donor-2', name: 'Sam', emails: [] }] }), 'en');
    expect(html).toContain(escapeHtml(t('en', 'info.emailsHiddenNoAddress')));
    expect(html).not.toContain('class="email-list"');
  });

  it('shows the same note for a one-person session that hides addresses', () => {
    const html = infoDoorView(data({ emailsHidden: true, people: [{ ...jane, emails: [] }] }), 'en');
    expect(html).toContain(escapeHtml(t('en', 'info.emailsHiddenNoAddress')));
    expect(html).not.toContain('jane@example.org');
  });

  it('groups a household by name and leaves out a person with nothing to show', () => {
    const html = infoDoorView(
      data({
        household: true,
        people: [
          { id: 'donor-1', name: 'Jane Donor', emails: [{ address: 'home@example.org', kind: 'household', label: 'subscribed' }] },
          { id: 'donor-2', name: 'Sam Donor', emails: [] },
        ],
      }),
      'en'
    );
    expect(html).toContain('<h3>Jane Donor</h3>');
    expect(html).not.toContain('<h3>Sam Donor</h3>');
  });

  it('shows the unavailable copy in place of the form while change requests are off', () => {
    const html = infoDoorView(data({ form: null }), 'en');
    expect(html).toContain(escapeHtml(t('en', 'changeRequest.unavailableBody')));
    expect(html).not.toContain('action="/en/portal/change-request"');
    expect(html).toContain('class="email-list"');
  });

  it('omits the address section when every address read failed, with the note', () => {
    const html = infoDoorView(data({ people: [{ ...jane, emails: null }], unavailableCount: 1 }), 'en');
    expect(html).toContain(t('en', 'portal.someRecordsUnavailable'));
    expect(html).not.toContain(escapeHtml(t('en', 'info.emailsHeading')));
  });
});

describe('loadInfoDoor', () => {
  // A letter-ready link (or a pre-0008 session) for one person: no address read at all.
  it('skips the address and verified reads for a one-person session with no sign-in address', async () => {
    const monday = {
      getDonorContactInfo: vi.fn(async () => contact),
      getDonorEmails: vi.fn(async () => ({ personal: 'jane@example.org', household: '', personalConsent: '', householdConsent: '' })),
    };
    const verifiedEmailStore = { recordVerified: vi.fn(), verifiedFor: vi.fn(async () => new Set<string>()) };
    const config = { changeRequests: { boardId: null } };
    const result = await loadInfoDoor(
      { donorItemIds: ['donor-1'], emailHash: null, orgGrants: [], scope: 'full', linkStage: null },
      { monday, verifiedEmailStore, config } as never,
      'off'
    );
    expect(result!.emailsHidden).toBe(true);
    expect(result!.people).toEqual([{ id: 'donor-1', name: 'Jane Donor', emails: [] }]);
    expect(monday.getDonorEmails).not.toHaveBeenCalled();
    expect(verifiedEmailStore.verifiedFor).not.toHaveBeenCalled();
  });

  describe('member emails', () => {
    const session = { donorItemIds: ['donor-1', 'donor-2'], emailHash: null, orgGrants: [], scope: 'full' as const, linkStage: null };
    const monday = () => ({ getDonorContactInfo: vi.fn(async (id: string) => ({ ...contact, id })), getDonorEmails: vi.fn() });
    const base = { verifiedEmailStore: { recordVerified: vi.fn(), verifiedFor: vi.fn(async () => new Set<string>()) }, config: { changeRequests: { boardId: null } } };

    it("reads each person's setting, and one failed read costs only that person's", async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const memberEmails = { state: vi.fn(async (id: string) => { if (id === 'donor-2') throw new Error('down'); return { off: true }; }) };
      const result = await loadInfoDoor(session, { ...base, monday: monday(), memberEmails } as never, 'off');
      expect(result!.memberEmails).toEqual({ 'donor-1': 'off', 'donor-2': 'unknown' });
      expect(result!.people).toHaveLength(2);
    });

    it('is null without the binding', async () => {
      const result = await loadInfoDoor(session, { ...base, monday: monday() } as never, 'off');
      expect(result!.memberEmails).toBeNull();
    });
  });
});
