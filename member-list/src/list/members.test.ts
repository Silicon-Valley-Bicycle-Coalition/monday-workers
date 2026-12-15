import { describe, it, expect } from 'vitest';
import {
  byLastName, csvCell, electionRunnerCsv, ELECTION_RUNNER_HEADER, listProblems, memberOn, membersOn,
  NO_EMAIL_HEADER, noEmailCsv, type Person,
} from './members';

const person = (over: Partial<Person> = {}): Person => ({
  itemId: '1', boardId: '10', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace',
  personalEmail: 'ada@example.org', householdEmail: '', tier: 'Member', since: '', until: '', ...over,
});

const D = '2026-11-16';

describe('memberOn', () => {
  it('uses periods when the person has any, and ignores the board then', () => {
    const p = person({ since: '2020-01-01', until: '2030-01-01' });
    expect(memberOn(p, [{ start: '2025-01-01', end: '2026-02-01' }], D, 'Lifetime')).toBeNull();
    expect(memberOn(p, [{ start: '2025-01-01', end: '2026-02-01' }, { start: '2026-11-16', end: '2027-12-16' }], D, 'Lifetime'))
      .toMatchObject({ memberUntil: '2027-12-16', source: 'periods' });
  });

  it('counts both ends of a period', () => {
    expect(memberOn(person(), [{ start: D, end: '2027-01-01' }], D, 'Lifetime')).not.toBeNull();
    expect(memberOn(person(), [{ start: '2025-10-16', end: D }], D, 'Lifetime')).not.toBeNull();
    expect(memberOn(person(), [{ start: '2026-11-17', end: null }], D, 'Lifetime')).toBeNull();
  });

  it('reads an open period as Lifetime', () => {
    expect(memberOn(person(), [{ start: '2019-05-01', end: null }], D, 'Lifetime')).toMatchObject({ memberUntil: 'Lifetime' });
  });

  it('falls back to Since and Until with no periods', () => {
    expect(memberOn(person({ since: '2026-01-01', until: '2027-02-01' }), undefined, D, 'Lifetime')).toMatchObject({ memberUntil: '2027-02-01', source: 'board' });
    expect(memberOn(person({ since: '2026-12-01', until: '2027-02-01' }), undefined, D, 'Lifetime')).toBeNull();
    expect(memberOn(person({ since: '2025-01-01', until: '2026-11-15' }), [], D, 'Lifetime')).toBeNull();
    expect(memberOn(person({ since: '', until: '2027-01-01' }), undefined, D, 'Lifetime')).toBeNull();
  });

  it('falls back to a Lifetime tier from its Since on, or always with no Since', () => {
    expect(memberOn(person({ tier: 'Lifetime' }), undefined, D, 'Lifetime')).toMatchObject({ memberUntil: 'Lifetime' });
    expect(memberOn(person({ tier: 'Lifetime', since: '2027-01-01' }), undefined, D, 'Lifetime')).toBeNull();
  });

  it('takes Personal Email, then Household Email', () => {
    expect(memberOn(person({ personalEmail: '', householdEmail: 'home@example.org', tier: 'Lifetime' }), undefined, D, 'Lifetime')?.email).toBe('home@example.org');
    expect(memberOn(person({ householdEmail: 'home@example.org', tier: 'Lifetime' }), undefined, D, 'Lifetime')?.email).toBe('ada@example.org');
  });
});

describe('membersOn', () => {
  it('lists each People item once', () => {
    const p = person({ tier: 'Lifetime' });
    expect(membersOn([p, p], new Map(), D, 'Lifetime')).toHaveLength(1);
  });
});

describe('the files', () => {
  const members = membersOn([
    person({ itemId: '3', name: 'Zed Adams', firstName: 'Zed', lastName: 'Adams', tier: 'Lifetime' }),
    person({ itemId: '2', name: 'Bea "B" Young, Jr.', firstName: 'Bea', lastName: 'Young', personalEmail: '', tier: 'Lifetime' }),
    person({ itemId: '1', name: 'Al Adams', firstName: 'Al', lastName: 'Adams', personalEmail: 'al@example.org', tier: 'Lifetime' }),
  ], new Map(), D, 'Lifetime').sort(byLastName);

  it('sorts by last name, then first name', () => {
    expect(members.map((m) => m.person.itemId)).toEqual(['1', '3', '2']);
  });

  it('writes Election Runner\'s header and leaves identifier, key and weight blank', () => {
    expect(electionRunnerCsv(members)).toBe(`${ELECTION_RUNNER_HEADER}\r\nAl Adams,,,al@example.org,\r\nZed Adams,,,ada@example.org,\r\n`);
  });

  it('puts members with no email in their own file, quoting where needed', () => {
    expect(noEmailCsv(members)).toBe(`${NO_EMAIL_HEADER}\r\n"Bea ""B"" Young, Jr.",2,Lifetime\r\n`);
  });

  it('defuses a cell a spreadsheet would run as a formula', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('two\nlines')).toBe('two lines');
  });
});

describe('listProblems', () => {
  it('passes a clean list', () => {
    expect(listProblems(membersOn([person({ tier: 'Lifetime' })], new Map(), D, 'Lifetime'))).toEqual([]);
  });

  it('names shared emails, bad emails and missing names by People item id only', () => {
    const list = membersOn([
      person({ itemId: '1', tier: 'Lifetime', personalEmail: 'Same@example.org' }),
      person({ itemId: '2', tier: 'Lifetime', personalEmail: 'same@example.org' }),
      person({ itemId: '3', tier: 'Lifetime', personalEmail: 'not an email' }),
      person({ itemId: '4', tier: 'Lifetime', name: ' ', personalEmail: 'four@example.org' }),
    ], new Map(), D, 'Lifetime');
    const problems = listProblems(list);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('People items: 1, 2.');
    expect(problems[1]).toContain('People items: 3.');
    expect(problems[2]).toContain('People items: 4.');
    expect(problems.join(' ')).not.toContain('example.org');
  });
});
