import { describe, it, expect } from 'vitest';
import { validateConfig } from './config';
import rawConfig from '../config/svbc.json';
import rawSandboxConfig from '../config/sandbox.json';

const ownerColumns = {
  giftLedgerJson: 'glj', lifetimeGiving: 'lg', giftCount: 'gc', firstGift: 'fg',
  thisYearAmount: 'tya', thisYearCount: 'tyc', lastYearAmount: 'lya', lastYearCount: 'lyc',
  largestGift: 'lag', smallestGift: 'smg', averageGift: 'avg', lastGiftDate: 'lgd', lastGiftAmount: 'lga',
};
const membershipColumns = { status: 'ms', tier: 'mt', since: 'msince', until: 'muntil',
  currentTermStart: 'mcts', memberType: 'mtype', lapseCount: 'mlc', lastLapsed: 'mll' };
const membership = {
  fromISO: '2026-10-16', eligibleGiftTypes: ['Donation'], minAmountCents: 100, termMonths: 13, lifetimeThresholdCents: 100000,
  statusLabels: { active: 'Active', lapsed: 'Lapsed' },
  tierLabels: { member: 'Member', lifetime: 'Lifetime' },
  typeLabels: { new: 'New', continuing: 'Continuing', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime' },
};
const volunteerBoard = {
  boardId: 7, columns: { attendee: 'att', event: 'ev', attendance: 'atd', role: 'role', hours: null },
  eventBoard: { boardId: 8, columns: { start: 'start' } },
  volunteerRoleLabels: ['Volunteer'], countedAttendanceLabels: ['Attended'],
};
const historicalVolunteerBoard = {
  boardId: 9, columns: { volunteer: 'vol', date: 'dt', hours: 'hrs', status: 'st' }, countedStatusLabels: ['Completed'],
};
const donationBoard = {
  boardId: 1,
  columns: { donorLink: 'dl', amount: 'am', date: 'dt', status: 'st', fiscalYear: null,
    giftType: 'gt', termStart: 'ts', termEnd: 'te', membershipType: 'mty' },
};
const base = {
  monday: { apiUrl: 'https://api.monday.com/v2', accountUrl: 'https://acme.monday.com' },
  fiscalYear: { startMonth: 7, timeZone: 'America/Los_Angeles' },
  custodian: { activeFiscalYears: 2, workspaceId: 1, capacityAlertPct: 80, alertItemId: null,
    annualSummaryBoardId: null, annualSummaryColumns: null },
  donationRollups: {
    receivedStatusLabel: 'Received',
    donationBoards: [donationBoard],
    ownerColumnsByBoard: { '2': { ...ownerColumns, membership: membershipColumns }, '3': ownerColumns },
    membership,
    volunteerBoards: [volunteerBoard], historicalVolunteerBoards: [historicalVolunteerBoard],
  },
};

describe('validateConfig — custodian.writesPerRun (issue #90)', () => {
  it('is optional: absent leaves the built-in default to the custodian', () => {
    expect(validateConfig(base).custodian.writesPerRun).toBeUndefined();
  });

  it('passes a positive integer through and rejects anything else', () => {
    expect(validateConfig({ ...base, custodian: { ...base.custodian, writesPerRun: 250 } }).custodian.writesPerRun).toBe(250);
    for (const bad of [0, -1, 2.5, '500'] as unknown[]) {
      expect(() => validateConfig({ ...base, custodian: { ...base.custodian, writesPerRun: bad } })).toThrow(/custodian\.writesPerRun/);
    }
  });
});

describe('validateConfig — custodian.bulkDailyShare', () => {
  it('is optional, and when set a number above 0 and at most 1', () => {
    expect(validateConfig(base).custodian.bulkDailyShare).toBeUndefined();
    expect(validateConfig({ ...base, custodian: { ...base.custodian, bulkDailyShare: 0.5 } }).custodian.bulkDailyShare).toBe(0.5);
    expect(validateConfig({ ...base, custodian: { ...base.custodian, bulkDailyShare: 1 } }).custodian.bulkDailyShare).toBe(1);
    for (const bad of [0, -0.1, 1.01, Number.NaN, '0.5'] as unknown[]) {
      expect(() => validateConfig({ ...base, custodian: { ...base.custodian, bulkDailyShare: bad } })).toThrow(/custodian\.bulkDailyShare/);
    }
  });
});

describe('validateConfig — custodian.sweepOwnersPerRun (issue #88)', () => {
  it('is optional, and when set an integer from 1 to 3,500 (35 sendBatch calls of 100)', () => {
    expect(validateConfig(base).custodian.sweepOwnersPerRun).toBeUndefined();
    expect(validateConfig({ ...base, custodian: { ...base.custodian, sweepOwnersPerRun: 1500 } }).custodian.sweepOwnersPerRun).toBe(1500);
    for (const bad of [0, 3501, 1.5, '1500'] as unknown[]) {
      expect(() => validateConfig({ ...base, custodian: { ...base.custodian, sweepOwnersPerRun: bad } })).toThrow(/custodian\.sweepOwnersPerRun/);
    }
  });
});

describe('validateConfig — fiscalYear block (issue #27)', () => {
  it('passes a valid block through', () => {
    expect(validateConfig(base).fiscalYear).toEqual({ startMonth: 7, timeZone: 'America/Los_Angeles' });
  });

  it('both shipped configs start the fiscal year on July 1, Pacific time', () => {
    expect(validateConfig(rawConfig).fiscalYear).toEqual({ startMonth: 7, timeZone: 'America/Los_Angeles' });
    expect(validateConfig(rawSandboxConfig).fiscalYear).toEqual({ startMonth: 7, timeZone: 'America/Los_Angeles' });
  });

  it('is required — there is no built-in default', () => {
    const { fiscalYear: _f, ...rest } = base;
    expect(() => validateConfig(rest)).toThrow(/fiscalYear/);
  });

  it.each([
    [{ startMonth: 0, timeZone: 'America/Los_Angeles' }],
    [{ startMonth: 13, timeZone: 'America/Los_Angeles' }],
    [{ startMonth: 7.5, timeZone: 'America/Los_Angeles' }],
    [{ startMonth: '7', timeZone: 'America/Los_Angeles' }],
    [{ startMonth: 7, timeZone: '' }],
    [{ startMonth: 7, timeZone: 'Pacific/Nowhere' }],
    [{ startMonth: 7 }],
  ])('rejects %j', (fiscalYear) => {
    expect(() => validateConfig({ ...base, fiscalYear })).toThrow(/fiscalYear/);
  });
});

// The block the README tells the operator to paste in AFTER migration 0005 is applied.
const documentedMembershipBlock = {
  fromISO: '2026-10-16', eligibleGiftTypes: ['Donation'], minAmountCents: 100, termMonths: 13, lifetimeThresholdCents: 100000,
  statusLabels: { active: 'Active', lapsed: 'Lapsed' },
  tierLabels: { member: 'Member', lifetime: 'Lifetime' },
  typeLabels: { new: 'New', continuing: 'Continuing', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime' },
};

describe('validateConfig — membershipTerms block', () => {
  const terms = {
    boardId: 77,
    columns: { person: 'p', start: 's', end: 'e', kind: 'k', activities: 'a', runKey: 'rk',
      coversUntil: 'cu', firstName: 'fn', lastName: 'ln', voterEmail: 've' },
    kindLabels: { new: 'New', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime', fromPeople: 'From People' },
    contactColumnsByBoard: { '2': { firstName: 'first', lastName: 'last', personalEmail: 'pe', householdEmail: 'he' } },
  };
  const withTerms = (t: unknown, m: unknown = membership) => ({ ...base, donationRollups: { ...base.donationRollups, membership: m, membershipTerms: t } });

  it('passes a full block through, and is off when missing or null', () => {
    expect(validateConfig(withTerms(terms)).donationRollups.membershipTerms).toEqual(terms);
    expect(validateConfig(withTerms(null)).donationRollups.membershipTerms).toBeNull();
    expect(validateConfig(base).donationRollups.membershipTerms).toBeNull();
  });

  it('needs the membership block', () => {
    expect(() => validateConfig(withTerms(terms, null))).toThrow(/membershipTerms" needs donationRollups.membership/);
  });

  it.each([
    ['boardId', { ...terms, boardId: '77' }, /membershipTerms.boardId must be a number/],
    ['a column', { ...terms, columns: { ...terms.columns, runKey: '' } }, /membershipTerms.columns.runKey/],
    ['a kind label', { ...terms, kindLabels: { ...terms.kindLabels, lifetime: '' } }, /kindLabels.lifetime must be a non-empty label/],
    ['a missing From People label', { ...terms, kindLabels: { ...terms.kindLabels, fromPeople: undefined } }, /kindLabels.fromPeople/],
    ['a missing Covers until column', { ...terms, columns: { ...terms.columns, coversUntil: undefined } }, /columns.coversUntil/],
    ['missing contact columns', { ...terms, contactColumnsByBoard: undefined }, /contactColumnsByBoard must be an object/],
    ['a bad contact column', { ...terms, contactColumnsByBoard: { '2': { ...terms.contactColumnsByBoard['2'], householdEmail: '' } } },
      /contactColumnsByBoard\["2"\].householdEmail/],
  ])('rejects a bad %s', (_what, bad, pattern) => {
    expect(() => validateConfig(withTerms(bad))).toThrow(pattern);
  });
});

describe('validateConfig — membership block', () => {
  it('accepts a full membership config and passes it through', () => {
    const cfg = validateConfig(base);
    expect(cfg.donationRollups.membership).toEqual({ ...membership, termChange: null });
    expect(cfg.donationRollups.ownerColumnsByBoard['2']!.membership).toEqual(membershipColumns);
    expect(cfg.donationRollups.ownerColumnsByBoard['3']!.membership).toBeUndefined();
    expect(cfg.donationRollups.donationBoards[0]!.columns.termStart).toBe('ts');
  });

  it('accepts an optional statusLabels.pending, and rejects an empty one', () => {
    const withPending = { ...base, donationRollups: { ...base.donationRollups,
      membership: { ...membership, statusLabels: { active: 'Active', lapsed: 'Lapsed', pending: 'Pending' } } } };
    expect(validateConfig(withPending).donationRollups.membership!.statusLabels.pending).toBe('Pending');
    expect(validateConfig(base).donationRollups.membership!.statusLabels.pending).toBeUndefined();
    const bad = { ...base, donationRollups: { ...base.donationRollups,
      membership: { ...membership, statusLabels: { active: 'Active', lapsed: 'Lapsed', pending: '' } } } };
    expect(() => validateConfig(bad)).toThrow(/statusLabels\.pending/);
    const boards = { ...base, donationRollups: { ...base.donationRollups, membership: { ...membership, pendingOwnerBoards: ['18437342592'] } } };
    expect(validateConfig(boards).donationRollups.membership!.pendingOwnerBoards).toEqual(['18437342592']);
    const badBoards = { ...base, donationRollups: { ...base.donationRollups, membership: { ...membership, pendingOwnerBoards: [] } } };
    expect(() => validateConfig(badBoards)).toThrow(/pendingOwnerBoards/);
  });

  it('passes a termChange through, and rejects a bad one', () => {
    const withChange = { ...base, donationRollups: { ...base.donationRollups,
      membership: { ...membership, termChange: { fromISO: '2027-01-01', termMonths: 12 } } } };
    expect(validateConfig(withChange).donationRollups.membership!.termChange).toEqual({ fromISO: '2027-01-01', termMonths: 12 });
    const bad = (termChange: unknown) => ({ ...base, donationRollups: { ...base.donationRollups, membership: { ...membership, termChange } } });
    expect(() => validateConfig(bad({ fromISO: 'Jan 1', termMonths: 12 }))).toThrow(/termChange\.fromISO/);
    expect(() => validateConfig(bad({ fromISO: '2027-01-01', termMonths: 0 }))).toThrow(/termChange\.termMonths/);
    expect(() => validateConfig(bad('2027-01-01'))).toThrow(/termChange\.fromISO/);
  });

  it('treats a missing or null membership block as off', () => {
    const { membership: _m, ...rest } = base.donationRollups;
    expect(validateConfig({ ...base, donationRollups: rest }).donationRollups.membership).toBeNull();
    expect(validateConfig({ ...base, donationRollups: { ...rest, membership: null } }).donationRollups.membership).toBeNull();
  });

  it('with membership off, term columns and owner membership columns are still optional', () => {
    const board = { boardId: 1, columns: { donorLink: 'dl', amount: 'am', date: 'dt', status: 'st', fiscalYear: null } };
    const cfg = validateConfig({ ...base, donationRollups: { ...base.donationRollups, membership: null, donationBoards: [board] } });
    expect(cfg.donationRollups.donationBoards[0]!.columns.termStart).toBeNull();
  });

  it.each([
    ['fromISO', 'not-a-date', /fromISO/],
    ['eligibleGiftTypes', [], /eligibleGiftTypes/],
    ['termMonths', 0, /termMonths/],
    ['lifetimeThresholdCents', -1, /lifetimeThresholdCents/],
    ['statusLabels', { active: 'Active' }, /statusLabels\.lapsed/],
    ['tierLabels', { member: '', lifetime: 'Lifetime' }, /tierLabels\.member/],
    ['typeLabels', { new: 'New', continuing: 'Continuing', lapsedRenewal: 'Lapsed renewal' }, /typeLabels\.lifetime/],
  ])('rejects a bad membership.%s', (key, value, pattern) => {
    const bad = { ...base, donationRollups: { ...base.donationRollups, membership: { ...membership, [key]: value } } };
    expect(() => validateConfig(bad)).toThrow(pattern);
  });

  it.each(['giftType', 'termStart', 'termEnd', 'membershipType'])(
    'requires donation board column %s when membership is on', (key) => {
      const { [key]: _drop, ...columns } = donationBoard.columns as Record<string, unknown>;
      const bad = { ...base, donationRollups: { ...base.donationRollups, donationBoards: [{ boardId: 1, columns }] } };
      expect(() => validateConfig(bad)).toThrow(new RegExp(`columns\\.${key}`));
    });

  it('requires at least one owner board with membership columns when membership is on', () => {
    const bad = { ...base, donationRollups: { ...base.donationRollups, ownerColumnsByBoard: { '3': ownerColumns } } };
    expect(() => validateConfig(bad)).toThrow(/at least one ownerColumnsByBoard entry must have "membership"/);
  });

  it('rejects a partial owner membership block', () => {
    const bad = { ...base, donationRollups: { ...base.donationRollups,
      ownerColumnsByBoard: { '2': { ...ownerColumns, membership: { status: 'ms', tier: 'mt', since: 'msince', until: 'muntil' } } } } };
    expect(() => validateConfig(bad)).toThrow(/membership\.currentTermStart/);
  });

  it('the shipped production config/svbc.json validates with the cutover board ids', () => {
    const cfg = validateConfig(rawConfig);
    expect(cfg.donationRollups.donationBoards[0]!.boardId).toBe(18437909794);
    expect(cfg.custodian.workspaceId).toBe(18201685);
    expect(cfg.custodian.annualSummaryBoardId).toBe(18438022323);
  });

  it('the shipped config/sandbox.json validates (the membership block may be on or off — see README "Enabling")', () => {
    expect(() => validateConfig(rawSandboxConfig)).not.toThrow();
  });

  it('the shipped sandbox config validates with the documented membership block switched on', () => {
    // The shipped sandbox config has membership off until Task 14 provisions the new People
    // columns, so switching it on also needs an owner membership block and the volunteer arrays.
    const raw = rawSandboxConfig.donationRollups.ownerColumnsByBoard as Record<string, any>;
    const enabled = { ...rawSandboxConfig, donationRollups: { ...rawSandboxConfig.donationRollups,
      ownerColumnsByBoard: { ...raw, '18437342592': { ...raw['18437342592'], membership: membershipColumns } },
      membership: documentedMembershipBlock, volunteerBoards: [], historicalVolunteerBoards: [], tiers: null } };
    expect(validateConfig(enabled).donationRollups.membership?.eligibleGiftTypes).toEqual(['Donation']);
  });
});

describe('validateConfig — membership activity rule (spec 2026-10-09)', () => {
  it('passes minAmountCents and the renamed type labels through', () => {
    const m = validateConfig(base).donationRollups.membership!;
    expect(m.minAmountCents).toBe(100);
    expect(m.typeLabels).toEqual({ new: 'New', continuing: 'Continuing', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime' });
  });
  it.each([
    ['minAmountCents', -1, /minAmountCents/],
    ['minAmountCents', 1.5, /minAmountCents/],
    ['typeLabels', { new: 'New', renewal: 'Renewal', reacquire: 'Reacquire', lifetime: 'Lifetime' }, /typeLabels\.continuing/],
  ])('rejects a bad membership.%s', (key, value, pattern) => {
    const bad = { ...base, donationRollups: { ...base.donationRollups, membership: { ...membership, [key]: value } } };
    expect(() => validateConfig(bad)).toThrow(pattern);
  });
  it('requires all eight owner membership columns', () => {
    const { lastLapsed: _l, ...seven } = membershipColumns;
    const bad = { ...base, donationRollups: { ...base.donationRollups, ownerColumnsByBoard: { '2': { ...ownerColumns, membership: seven } } } };
    expect(() => validateConfig(bad)).toThrow(/membership\.lastLapsed/);
  });
  it('passes volunteer boards through, hours may be null, arrays may be empty', () => {
    const cfg = validateConfig(base).donationRollups;
    expect(cfg.volunteerBoards).toEqual([volunteerBoard]);
    expect(cfg.historicalVolunteerBoards).toEqual([historicalVolunteerBoard]);
    const empty = validateConfig({ ...base, donationRollups: { ...base.donationRollups, volunteerBoards: [], historicalVolunteerBoards: [] } });
    expect(empty.donationRollups.volunteerBoards).toEqual([]);
  });
  it('requires both volunteer arrays when membership is on, and defaults them to [] when it is off', () => {
    const { volunteerBoards: _v, ...rest } = base.donationRollups;
    expect(() => validateConfig({ ...base, donationRollups: rest })).toThrow(/volunteerBoards/);
    const off = validateConfig({ ...base, donationRollups: { ...rest, membership: null, historicalVolunteerBoards: undefined } });
    expect(off.donationRollups.volunteerBoards).toEqual([]);
    expect(off.donationRollups.historicalVolunteerBoards).toEqual([]);
  });
  it('historicalVolunteerBoards[].columns.historical is optional, but a non-string or empty value is rejected', () => {
    const withCol = (historical: unknown) => ({ ...base, donationRollups: { ...base.donationRollups,
      historicalVolunteerBoards: [{ ...historicalVolunteerBoard, columns: { ...historicalVolunteerBoard.columns, historical } }] } });
    expect(validateConfig(withCol('hist')).donationRollups.historicalVolunteerBoards[0]!.columns.historical).toBe('hist');
    expect(validateConfig(base).donationRollups.historicalVolunteerBoards[0]!.columns.historical).toBeUndefined();
    expect(() => validateConfig(withCol(7))).toThrow(/historicalVolunteerBoards\[0\]\.columns\.historical/);
    expect(() => validateConfig(withCol(''))).toThrow(/historicalVolunteerBoards\[0\]\.columns\.historical/);
  });
  it.each([
    ['columns.attendee', { ...volunteerBoard, columns: { ...volunteerBoard.columns, attendee: '' } }, /volunteerBoards\[0\]\.columns\.attendee/],
    ['eventBoard.columns.start', { ...volunteerBoard, eventBoard: { boardId: 8, columns: { start: '' } } }, /eventBoard\.columns\.start/],
    ['volunteerRoleLabels', { ...volunteerBoard, volunteerRoleLabels: [] }, /volunteerRoleLabels/],
    ['hours as a number', { ...volunteerBoard, columns: { ...volunteerBoard.columns, hours: 3 } }, /columns\.hours/],
  ])('rejects a bad volunteerBoards %s', (_label, board, pattern) => {
    const bad = { ...base, donationRollups: { ...base.donationRollups, volunteerBoards: [board] } };
    expect(() => validateConfig(bad)).toThrow(pattern);
  });
  it('rejects a historical volunteer board missing its status column', () => {
    const { status: _s, ...columns } = historicalVolunteerBoard.columns;
    const bad = { ...base, donationRollups: { ...base.donationRollups, historicalVolunteerBoards: [{ ...historicalVolunteerBoard, columns }] } };
    expect(() => validateConfig(bad)).toThrow(/historicalVolunteerBoards\[0\]\.columns\.status/);
  });
});

// The affiliation cases below index real owner-board keys, so they build on the shipped
// sandbox config (real ids); svbc.json is the production placeholder file.
const rawBase = () => JSON.parse(JSON.stringify(rawSandboxConfig)) as Record<string, any>;

describe('validateConfig — affiliations block', () => {
  it('accepts affiliations: null (feature gated off) even when actingForLink is already wired', () => {
    // The shipped sandbox config's Donations board carries a real Acting for column id
    // regardless of whether the affiliations feature itself is on — validateAffiliations passes
    // actingForLink through unchanged; it isn't forced to null. Force affiliations off here to
    // test that path explicitly, since the shipped config now has it on (see the next test).
    const raw = rawBase();
    raw.affiliations = null;
    const cfg = validateConfig(raw);
    expect(cfg.affiliations).toBeNull();
    expect(cfg.donationRollups.donationBoards[0]!.columns.actingForLink).toBe('board_relation_mm8h44js');
  });
  it('the shipped sandbox config has the affiliations feature on, wired to the real Affiliations board', () => {
    const cfg = validateConfig(rawBase());
    expect(cfg.affiliations).toEqual({
      boardId: 18437342615,
      columns: {
        personLink: 'board_relation_mm8hvr9x',
        attributedGiving: 'numeric_mm8htx9k',
        attributedGiftCount: 'numeric_mm8hn5vv',
        lastAttributedGift: 'date_mm8hy6jg',
      },
      employerSync: {
        currentStatusLabel: 'Current',
        columns: { organizationLink: 'board_relation_mm8h730r', status: 'color_mm8h68bj', primary: 'boolean_mm8hz6xj' },
        ownerColumnsByBoard: {
          '18437342592': { employerName: 'text_mm8hdpm', affiliationsLink: 'board_relation_mm966ap8' },
          '18437342607': { employerName: 'text_mm8h2x1t', affiliationsLink: 'board_relation_mm963mdt' },
        },
      },
    });
  });
  it('rejects an employerSync block missing a column or a board\'s Employer Name', () => {
    const raw = rawBase();
    delete raw.affiliations.employerSync.columns.status;
    expect(() => validateConfig(raw)).toThrow(/employerSync\.columns\.status/);
    const raw2 = rawBase();
    delete raw2.affiliations.employerSync.ownerColumnsByBoard['18437342592'].employerName;
    expect(() => validateConfig(raw2)).toThrow(/employerSync\.ownerColumnsByBoard\[18437342592\]\.employerName/);
  });
  it('accepts a full affiliations block and an optional organizationalGiving owner column', () => {
    const raw = rawBase();
    raw.affiliations = { boardId: 555, columns: { personLink: 'br_p', attributedGiving: 'n_ag',
      attributedGiftCount: 'n_agc', lastAttributedGift: 'd_lag' } };
    raw.donationRollups.donationBoards[0].columns.actingForLink = 'br_af';
    raw.donationRollups.ownerColumnsByBoard['18437342592'].organizationalGiving = 'n_og';
    const cfg = validateConfig(raw);
    expect(cfg.affiliations).toEqual({ boardId: 555, columns: { personLink: 'br_p', attributedGiving: 'n_ag',
      attributedGiftCount: 'n_agc', lastAttributedGift: 'd_lag' } });
    expect(cfg.donationRollups.donationBoards[0]!.columns.actingForLink).toBe('br_af');
    expect(cfg.donationRollups.ownerColumnsByBoard['18437342592']!.organizationalGiving).toBe('n_og');
    expect(cfg.donationRollups.ownerColumnsByBoard['18437342579']!.organizationalGiving).toBeUndefined();
  });
  it('rejects an affiliations block missing a column, and a block without actingForLink on the donation board', () => {
    const raw = rawBase();
    raw.affiliations = { boardId: 555, columns: { personLink: 'br_p', attributedGiving: 'n_ag', attributedGiftCount: 'n_agc' } };
    expect(() => validateConfig(raw)).toThrow(/affiliations\.columns\.lastAttributedGift/);
    raw.affiliations.columns.lastAttributedGift = 'd_lag';
    // The shipped sandbox config already has actingForLink wired; null it out here so this
    // case still exercises the "missing actingForLink" rejection on its own terms.
    raw.donationRollups.donationBoards[0].columns.actingForLink = null;
    expect(() => validateConfig(raw)).toThrow(/actingForLink.*required when affiliations is set/);
  });
});

describe('classification and donor level config', () => {
  const classification = { fundingStream: 'fs', giftSize: 'gs', fiscalQuarter: 'fq', giftFiscalYear: 'gfy' };
  const donorLevelCfg = {
    leadershipLifetimeCents: 500000, majorLifetimeCents: 50000, majorLargestCents: 20000,
    labels: { leadership: 'Leadership', major: 'Major', donor: 'Donor' },
  };
  const withBoard = (columns: Record<string, unknown>) =>
    ({ ...base, donationRollups: { ...base.donationRollups, donationBoards: [{ ...donationBoard, columns: { ...donationBoard.columns, ...columns } }] } });

  it('defaults classification to null and donorLevel to null when omitted', () => {
    const cfg = validateConfig(base);
    expect(cfg.donationRollups.donationBoards[0]!.columns.classification).toBeNull();
    expect(cfg.donationRollups.donorLevel).toBeNull();
  });

  it('accepts a full classification block', () => {
    const cfg = validateConfig(withBoard({ classification }));
    expect(cfg.donationRollups.donationBoards[0]!.columns.classification).toEqual(classification);
  });

  it('rejects a classification block missing a column', () => {
    const { giftSize: _omit, ...partial } = classification;
    expect(() => validateConfig(withBoard({ classification: partial })))
      .toThrow(/classification\.giftSize must be a Monday column id string/);
  });

  it('accepts an optional acknowledgmentTier column in the classification block', () => {
    const cfg = validateConfig(withBoard({ classification: { ...classification, acknowledgmentTier: 'at' } }));
    expect(cfg.donationRollups.donationBoards[0]!.columns.classification).toEqual({ ...classification, acknowledgmentTier: 'at' });
  });

  it('accepts an optional matchingCompany column in the classification block', () => {
    const cfg = validateConfig(withBoard({ classification: { ...classification, matchingCompany: 'mc' } }));
    expect(cfg.donationRollups.donationBoards[0]!.columns.classification).toEqual({ ...classification, matchingCompany: 'mc' });
  });

  it('rejects an empty matchingCompany column id', () => {
    expect(() => validateConfig(withBoard({ classification: { ...classification, matchingCompany: '' } })))
      .toThrow(/matchingCompany/);
  });

  it('rejects an empty acknowledgmentTier column id', () => {
    expect(() => validateConfig(withBoard({ classification: { ...classification, acknowledgmentTier: '' } })))
      .toThrow(/classification\.acknowledgmentTier must be a Monday column id string or omitted/);
  });

  it('accepts donorLevel thresholds and an owner donorLevel column', () => {
    const raw = { ...base, donationRollups: { ...base.donationRollups, donorLevel: donorLevelCfg,
      ownerColumnsByBoard: { ...base.donationRollups.ownerColumnsByBoard,
        '2': { ...base.donationRollups.ownerColumnsByBoard['2'], donorLevel: 'dlv' } } } };
    const cfg = validateConfig(raw);
    expect(cfg.donationRollups.donorLevel).toEqual(donorLevelCfg);
    expect(cfg.donationRollups.ownerColumnsByBoard['2']!.donorLevel).toBe('dlv');
  });

  it('rejects non-integer or negative thresholds', () => {
    const raw = { ...base, donationRollups: { ...base.donationRollups, donorLevel: { ...donorLevelCfg, majorLargestCents: 199.5 } } };
    expect(() => validateConfig(raw)).toThrow(/donorLevel\.majorLargestCents must be a non-negative integer/);
  });

  it('rejects leadership below major', () => {
    const raw = { ...base, donationRollups: { ...base.donationRollups, donorLevel: { ...donorLevelCfg, leadershipLifetimeCents: 100 } } };
    expect(() => validateConfig(raw)).toThrow(/leadershipLifetimeCents must be >= majorLifetimeCents/);
  });
});

describe('validateConfig — recurringGifts block (monday-migration docs/35 §3.1)', () => {
  const recurringGifts = { boardId: 50, columns: { donorLink: 'rdl', status: 'rst' }, activeStatusLabel: 'Active' };
  const withFlag = { '2': { ...ownerColumns, membership: membershipColumns, hasActiveRecurringGift: 'rg' }, '3': ownerColumns };

  it('defaults to null (duty off) when omitted', () => {
    expect(validateConfig(base).donationRollups.recurringGifts).toBeNull();
  });

  it('accepts the board, its two columns and the Active label, plus the People flag column', () => {
    const cfg = validateConfig({ ...base, donationRollups: { ...base.donationRollups, recurringGifts, ownerColumnsByBoard: withFlag } });
    expect(cfg.donationRollups.recurringGifts).toEqual(recurringGifts);
    expect(cfg.donationRollups.ownerColumnsByBoard['2']!.hasActiveRecurringGift).toBe('rg');
  });

  it('rejects a recurringGifts block with no owner board carrying the flag column', () => {
    expect(() => validateConfig({ ...base, donationRollups: { ...base.donationRollups, recurringGifts } }))
      .toThrow(/hasActiveRecurringGift/);
  });

  it('rejects a missing column id or label', () => {
    for (const bad of [{ ...recurringGifts, columns: { donorLink: 'rdl' } }, { ...recurringGifts, activeStatusLabel: '' }]) {
      expect(() => validateConfig({ ...base, donationRollups: { ...base.donationRollups, recurringGifts: bad,
        ownerColumnsByBoard: withFlag } })).toThrow(/recurringGifts/);
    }
  });
});

describe('validateConfig — grantGifts block (the nightly grants duty)', () => {
  const grantGifts = { boardId: 70, columns: { status: 'st', fiscalYear: 'fy', donations: 'dn', amount: 'am' },
    statusLabels: ['Awarded', 'Completed'], fiscalYearsBack: 1 };
  const withGrants = (g: unknown) => ({ ...base, donationRollups: { ...base.donationRollups, grantGifts: g } });

  it('defaults to null (duty off) when omitted', () => {
    expect(validateConfig(base).donationRollups.grantGifts).toBeNull();
  });

  it('accepts the board, its four columns and the status labels', () => {
    expect(validateConfig(withGrants(grantGifts)).donationRollups.grantGifts).toEqual(grantGifts);
  });

  it('defaults fiscalYearsBack to 1', () => {
    const { fiscalYearsBack: _, ...rest } = grantGifts;
    expect(validateConfig(withGrants(rest)).donationRollups.grantGifts!.fiscalYearsBack).toBe(1);
  });

  it('rejects a missing column, empty labels, or a bad fiscalYearsBack', () => {
    for (const bad of [{ ...grantGifts, columns: { status: 'st', fiscalYear: 'fy', amount: 'am' } }, { ...grantGifts, statusLabels: [] },
      { ...grantGifts, fiscalYearsBack: -1 }, { ...grantGifts, fiscalYearsBack: 1.5 }, { ...grantGifts, boardId: '70' }, []]) {
      expect(() => validateConfig(withGrants(bad))).toThrow(/grantGifts/);
    }
  });
});

describe('validateConfig — rollCall block', () => {
  const rollCall = {
    boardId: 60, firstFiscalYear: 2026, excludedGiftTypes: ['Contracts', 'In-kind'], writesPerRun: 100,
    columns: { fiscalYear: 'fy', tier: 'tr', type: 'ty', listed: 'li', total: 'to', gifts: 'gi',
      people: 'pe', organization: 'or', reviewNote: 'rn', rowKey: 'rk' },
    donations: { boardId: 70, columns: { amount: 'am', date: 'dt', status: 'st', fiscalYear: 'dfy', giftType: 'gt',
      donorLink: 'dl', matchedBy: 'mb', anonymous: 'an' } },
    people: { '2': { householdId: 'hid', householdGreeting: 'hg', householdEmail: 'he', doNotSolicit: 'dns', dontList: 'dl2' } },
    organizations: { boardId: 80, columns: { recognitionName: 'rec', dontList: 'dl3' } },
  };
  const withRollCall = (rc: unknown) => ({ ...base, donationRollups: { ...base.donationRollups, rollCall: rc } });

  it('defaults to null (duty off) when omitted or null', () => {
    expect(validateConfig(base).donationRollups.rollCall).toBeNull();
    expect(validateConfig(withRollCall(null)).donationRollups.rollCall).toBeNull();
  });

  it('accepts a full block', () => {
    expect(validateConfig(withRollCall(rollCall)).donationRollups.rollCall).toEqual(rollCall);
  });

  it('accepts the optional §10 columns, and rejects one that is present but not a column id', () => {
    const full = { ...rollCall, columns: { ...rollCall.columns, householdName: 'text_hn' },
      donations: { ...rollCall.donations, columns: { ...rollCall.donations.columns, inKindValue: 'numeric_ik', recognitionFiscalYear: 'text_rfy' } } };
    expect(validateConfig(withRollCall(full)).donationRollups.rollCall).toEqual(full);
    expect(validateConfig(withRollCall(rollCall)).donationRollups.rollCall!.columns).not.toHaveProperty('householdName');
    expect(() => validateConfig(withRollCall({ ...rollCall, columns: { ...rollCall.columns, householdName: '' } })))
      .toThrow(/donationRollups\.rollCall\.columns\.householdName/);
    expect(() => validateConfig(withRollCall({ ...rollCall, donations: { ...rollCall.donations,
      columns: { ...rollCall.donations.columns, recognitionFiscalYear: 7 } } }))).toThrow(/donations\.columns\.recognitionFiscalYear/);
  });

  it('accepts the optional mailing address columns (spec §11), and rejects one that is not a column id', () => {
    const full = { ...rollCall, columns: { ...rollCall.columns, mailingAddress: 'text_ma' },
      people: { '2': { ...rollCall.people['2'], address: 'text_a', doNotMail: 'boolean_d' } },
      organizations: { boardId: 80, columns: { ...rollCall.organizations.columns, address: 'text_o' } } };
    expect(validateConfig(withRollCall(full)).donationRollups.rollCall).toEqual(full);
    expect(() => validateConfig(withRollCall({ ...full, columns: { ...full.columns, mailingAddress: '' } })))
      .toThrow(/rollCall\.columns\.mailingAddress/);
    expect(() => validateConfig(withRollCall({ ...full, people: { '2': { ...full.people['2'], doNotMail: 7 } } })))
      .toThrow(/people\["2"\]\.doNotMail/);
    expect(() => validateConfig(withRollCall({ ...full, organizations: { boardId: 80, columns: { ...full.organizations.columns, address: '' } } })))
      .toThrow(/organizations\.columns\.address/);
  });

  it('accepts the optional List column and recognition lists (spec §12), and checks them', () => {
    const lists = { individuals: 'Individual Donors', byStream: { 'Sponsorships': 'Corporate Sponsors', 'Matching Donations': 'Corporate Sponsors' },
      organizationsDefault: 'Grants & Institutional Support' };
    const full = { ...rollCall, columns: { ...rollCall.columns, list: 'color_lst' }, lists };
    expect(validateConfig(withRollCall(full)).donationRollups.rollCall).toEqual(full);
    expect(validateConfig(withRollCall(rollCall)).donationRollups.rollCall).not.toHaveProperty('lists');
    expect(() => validateConfig(withRollCall({ ...full, lists: { ...lists, byStream: { Sponsorship: 'Corporate Sponsors' } } })))
      .toThrow(/lists\.byStream has "Sponsorship", which isn't a Funding Stream/);
    expect(() => validateConfig(withRollCall({ ...full, lists: { ...lists, individuals: ' ' } }))).toThrow(/lists\.individuals/);
    expect(() => validateConfig(withRollCall({ ...full, columns: { ...full.columns, list: '' } }))).toThrow(/rollCall\.columns\.list/);
  });

  it('defaults excludedGiftTypes to ["Contracts"] and writesPerRun to 500', () => {
    const { excludedGiftTypes: _e, writesPerRun: _w, ...bare } = rollCall;
    const cfg = validateConfig(withRollCall(bare)).donationRollups.rollCall!;
    expect(cfg.excludedGiftTypes).toEqual(['Contracts']);
    expect(cfg.writesPerRun).toBe(500);
  });

  it('names the path of a missing column id', () => {
    const { rowKey: _r, ...columns } = rollCall.columns;
    expect(() => validateConfig(withRollCall({ ...rollCall, columns })))
      .toThrow(/donationRollups\.rollCall\.columns\.rowKey/);
    expect(() => validateConfig(withRollCall({ ...rollCall, people: { '2': { householdId: 'x' } } })))
      .toThrow(/donationRollups\.rollCall\.people\["2"\]\.householdGreeting/);
    const { date: _d, ...donationColumns } = rollCall.donations.columns;
    expect(() => validateConfig(withRollCall({ ...rollCall, donations: { ...rollCall.donations, columns: donationColumns } })))
      .toThrow(/donationRollups\.rollCall\.donations\.columns\.date/);
  });

  it('rejects a non-integer firstFiscalYear', () => {
    for (const bad of [2026.5, '2026', undefined]) {
      expect(() => validateConfig(withRollCall({ ...rollCall, firstFiscalYear: bad }))).toThrow(/firstFiscalYear/);
    }
  });
});

describe('sponsorships config', () => {
  const sponsorships = {
    organizationsBoardId: 2,
    giftTypes: ['Sponsorship'],
    inKindGiftTypes: ['In Kind Donation / Sponsorship'],
    yearBasis: 'calendar',
    windowYears: 7,
    pipelineBoards: { '18391037433': 'BTWD', '18390869107': 'Advocacy Summit' },
  };
  const withSponsorships = (s: unknown) =>
    ({ ...base, donationRollups: { ...base.donationRollups, sponsorships: s } });

  it('validates a sponsorships block', () => {
    const cfg = validateConfig(withSponsorships(sponsorships));
    expect(cfg.donationRollups.sponsorships).toEqual(sponsorships);
  });

  it('accepts an empty event name, for a board whose group titles name the event', () => {
    const cfg = validateConfig(withSponsorships({ ...sponsorships, pipelineBoards: { '18391037433': '' } }));
    expect(cfg.donationRollups.sponsorships?.pipelineBoards).toEqual({ '18391037433': '' });
  });

  it('sponsorships null or missing parses as null', () => {
    expect(validateConfig(base).donationRollups.sponsorships).toBeNull();
    expect(validateConfig(withSponsorships(null)).donationRollups.sponsorships).toBeNull();
  });

  it('rejects windowYears 0', () => {
    expect(() => validateConfig(withSponsorships({ ...sponsorships, windowYears: 0 })))
      .toThrow(/donationRollups\.sponsorships\.windowYears/);
  });

  it('rejects yearBasis "weekly"', () => {
    expect(() => validateConfig(withSponsorships({ ...sponsorships, yearBasis: 'weekly' })))
      .toThrow(/donationRollups\.sponsorships\.yearBasis/);
  });

  it('rejects organizationsBoardId not in ownerColumnsByBoard', () => {
    expect(() => validateConfig(withSponsorships({ ...sponsorships, organizationsBoardId: 99 })))
      .toThrow(/donationRollups\.sponsorships\.organizationsBoardId/);
  });

  it('accepts the optional sponsorship board columns', () => {
    const cfg = validateConfig(withBoardCols({ sponsorshipCycle: 'sc', inKindValue: 'ikv', sponsorshipPipelineLinks: ['pl1', 'pl2'] }));
    const c = cfg.donationRollups.donationBoards[0]!.columns;
    expect(c.sponsorshipCycle).toBe('sc');
    expect(c.inKindValue).toBe('ikv');
    expect(c.sponsorshipPipelineLinks).toEqual(['pl1', 'pl2']);
  });

  it('rejects an empty pipeline link id', () => {
    expect(() => validateConfig(withBoardCols({ sponsorshipPipelineLinks: [''] })))
      .toThrow(/sponsorshipPipelineLinks/);
  });

  function withBoardCols(columns: Record<string, unknown>) {
    return { ...base, donationRollups: { ...base.donationRollups, donationBoards: [{ ...donationBoard, columns: { ...donationBoard.columns, ...columns } }] } };
  }
});

describe('validateConfig — monday.accountId (issue #110)', () => {
  it('both shipped configs name the SVBC Monday account webhook JWTs must carry', () => {
    expect(validateConfig(rawConfig).monday.accountId).toBe(26331880);
    expect(validateConfig(rawSandboxConfig).monday.accountId).toBe(26331880);
  });

  it('is optional, and a positive integer when set', () => {
    expect(validateConfig(base).monday.accountId).toBeUndefined();
    for (const accountId of [0, -1, 1.5, '26331880', null]) {
      expect(() => validateConfig({ ...base, monday: { ...base.monday, accountId } }), String(accountId)).toThrow(/monday\.accountId/);
    }
  });
});

describe('validateConfig — donationRollups.tiers (execution plan PR 9)', () => {
  const tiers = {
    season: { startISO: '2026-08-01', endISO: '2027-02-28' },
    shiftBoardIds: ['9'],
    levels: [{ tier: 1, shifts: 0, requires: ['portalSignIn'] }, { tier: 2, shifts: 1, requires: [] }],
  };
  const withTiers = (t: unknown) => ({ ...base, donationRollups: { ...base.donationRollups, tiers: t } });

  it('is off when absent or null', () => {
    expect(validateConfig(base).donationRollups.tiers).toBeNull();
    expect(validateConfig(withTiers(null)).donationRollups.tiers).toBeNull();
  });
  it('passes a valid block through', () => {
    expect(validateConfig(withTiers(tiers)).donationRollups.tiers).toEqual(tiers);
  });
  it('rejects a bad season, a board that is not a historical Volunteers board, and bad levels', () => {
    expect(() => validateConfig(withTiers({ ...tiers, season: { startISO: '2027-03-01', endISO: '2027-02-28' } }))).toThrow(/tiers\.season/);
    expect(() => validateConfig(withTiers({ ...tiers, shiftBoardIds: ['7'] }))).toThrow(/tiers\.shiftBoardIds/);
    expect(() => validateConfig(withTiers({ ...tiers, levels: [] }))).toThrow(/tiers\.levels/);
    expect(() => validateConfig(withTiers({ ...tiers, levels: [{ tier: 1, shifts: 0, requires: [] }, { tier: 1, shifts: 1, requires: [] }] }))).toThrow(/levels\[1\]\.tier/);
    expect(() => validateConfig(withTiers({ ...tiers, levels: [{ tier: 1, shifts: -1, requires: [] }] }))).toThrow(/levels\[0\]\.shifts/);
    expect(() => validateConfig(withTiers({ ...tiers, levels: [{ tier: 1, shifts: 0, requires: ['donor'] }] }))).toThrow(/levels\[0\]\.requires/);
  });
  it('validates the optional output block', () => {
    const output = { writes: false, peopleBoardId: 2, tierColumn: 'tc', labels: { 1: 'Tier 1', 2: 'Tier 2' },
      rewards: { boardId: 5, columns: { person: 'p', tier: 't', season: 's', reward: 'r' }, items: { 2: 'Badge' } } };
    expect(validateConfig(withTiers({ ...tiers, output })).donationRollups.tiers?.output).toEqual(output);
    expect(() => validateConfig(withTiers({ ...tiers, output: { ...output, writes: 'yes' } }))).toThrow(/output\.writes/);
    expect(() => validateConfig(withTiers({ ...tiers, output: { ...output, labels: { 1: 'Tier 1' } } }))).toThrow(/output\.labels/);
    expect(() => validateConfig(withTiers({ ...tiers, output: { ...output, rewards: { ...output.rewards, items: { 9: 'x' } } } }))).toThrow(/rewards\.items/);
    expect(() => validateConfig(withTiers({ ...tiers, output: { ...output, rewards: { ...output.rewards, columns: { person: 'p' } } } }))).toThrow(/rewards\.columns\.tier/);
  });
  it('the sandbox config carries the draft tiers and production has none yet', () => {
    expect(validateConfig(rawSandboxConfig).donationRollups.tiers?.levels.map((l) => l.tier)).toEqual([1, 2, 3, 4, 5]);
    expect(validateConfig(rawSandboxConfig).donationRollups.tiers?.output?.writes).toBe(false);
    expect(validateConfig(rawConfig).donationRollups.tiers).toBeNull();
  });
});
