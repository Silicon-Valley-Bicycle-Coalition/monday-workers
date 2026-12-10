import { describe, it, expect } from 'vitest';
import { latestUpdate, planKind, type ClassFacts, type RosterEntry } from './plan';
import type { ClassEmailRow } from '../db/classEmails';

const STARTS = '2026-11-10T18:00:00.000Z';
const ENDS = '2026-11-10T20:00:00.000Z';
const BEFORE = new Date('2026-11-09T12:00:00.000Z');
const DURING = new Date('2026-11-10T19:00:00.000Z');
const AFTER = new Date('2026-11-11T12:00:00.000Z');

const facts: ClassFacts = { startsAt: STARTS, endsAt: ENDS, eventbriteStatus: 'live' };

function entry(id: string, attendance: string, over: Partial<RosterEntry> = {}): RosterEntry {
  return { registrationId: id, attendance, role: 'Participant', email: `${id}@x.org`, firstName: `F${id}`, name: `F${id} L`, shift: '', start: null, end: null, ...over };
}

function row(id: string, status: ClassEmailRow['status'], kind: ClassEmailRow['kind'] = 'reminder', round = 0): ClassEmailRow {
  return { eventId: 'e1', kind, registrationId: id, status, claimedAt: '2026-11-09T00:00:00.000Z', resolvedAt: status === 'claimed' ? null : '2026-11-09T00:01:00.000Z', round };
}

const ids = (p: { recipients: { registrationId: string }[] }) => p.recipients.map((r) => r.registrationId);

describe('planKind', () => {
  it('reminder goes to Registered participants', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'Attended'), entry('c', 'No Show'), entry('d', 'Canceled')];
    const plan = planKind('reminder', facts, roster, [], BEFORE);
    expect(plan.refusal).toBeNull();
    expect(ids(plan)).toEqual(['a']);
  });

  it('excludes volunteers and blank emails', () => {
    const roster = [
      entry('a', 'Registered'),
      entry('b', 'Registered', { role: 'Volunteer' }),
      entry('c', 'Registered', { email: '' }),
      entry('d', 'Registered', { email: '   ' }),
    ];
    expect(ids(planKind('reminder', facts, roster, [], BEFORE))).toEqual(['a']);
  });

  describe('on a volunteer event', () => {
    const volunteerFacts: ClassFacts = { ...facts, audienceRole: 'Volunteer' };

    it('goes to Volunteers, not Participants', () => {
      const roster = [entry('v', 'Registered', { role: 'Volunteer' }), entry('p', 'Registered')];
      expect(ids(planKind('reminder', volunteerFacts, roster, [], BEFORE))).toEqual(['v']);
    });

    it('counts checked-in Volunteers for the check-in guard', () => {
      const roster = [entry('v', 'Attended', { role: 'Volunteer' }), entry('w', 'Registered', { role: 'Volunteer' })];
      const thanks = planKind('thank-you', volunteerFacts, roster, [], AFTER);
      expect(thanks.refusal).toBeNull();
      expect(thanks.checkedIn).toBe(1);
      expect(ids(thanks)).toEqual(['v']);
      expect(ids(planKind('missed-you', volunteerFacts, roster, [], AFTER))).toEqual(['w']);
    });

    it('a checked-in Participant does not open a missed-you to the volunteers', () => {
      const roster = [entry('p', 'Attended'), entry('w', 'Registered', { role: 'Volunteer' })];
      expect(planKind('missed-you', volunteerFacts, roster, [], AFTER).refusal).not.toBeNull();
    });
  });

  it('reminder refused once the class has started', () => {
    const roster = [entry('a', 'Registered')];
    for (const now of [new Date(STARTS), DURING, AFTER]) {
      const plan = planKind('reminder', facts, roster, [], now);
      expect(plan.refusal).not.toBeNull();
      expect(plan.recipients).toEqual([]);
    }
  });

  it('thank-you and missed-you refused before the class ends', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'No Show')];
    for (const kind of ['thank-you', 'missed-you'] as const) {
      for (const now of [BEFORE, DURING]) {
        const plan = planKind(kind, facts, roster, [], now);
        expect(plan.refusal).not.toBeNull();
        expect(plan.recipients).toEqual([]);
      }
      expect(planKind(kind, facts, roster, [], new Date(ENDS)).refusal).toBeNull();
    }
  });

  it('thank-you and missed-you refused when nobody Attended', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'No Show')];
    for (const kind of ['thank-you', 'missed-you'] as const) {
      const plan = planKind(kind, facts, roster, [], AFTER);
      expect(plan.refusal).toContain('checked in');
      expect(plan.recipients).toEqual([]);
    }
  });

  it('an Attended volunteer alone does not satisfy the check-in guard', () => {
    const roster = [entry('v', 'Attended', { role: 'Volunteer' }), entry('a', 'Registered')];
    for (const kind of ['thank-you', 'missed-you'] as const) {
      const plan = planKind(kind, facts, roster, [], AFTER);
      expect(plan.refusal).toContain('checked in');
      expect(plan.recipients).toEqual([]);
    }
  });

  it('an Attended row with a blank email alone does not satisfy the check-in guard', () => {
    for (const email of ['', '   ']) {
      const roster = [entry('b', 'Attended', { email }), entry('a', 'Registered')];
      for (const kind of ['thank-you', 'missed-you'] as const) {
        const plan = planKind(kind, facts, roster, [], AFTER);
        expect(plan.refusal).toContain('checked in');
        expect(plan.recipients).toEqual([]);
      }
    }
  });

  it("a volunteer's Attended address doesn't block a participant's missed-you", () => {
    const roster = [
      entry('p', 'Attended'),
      entry('v', 'Attended', { role: 'Volunteer', email: 'shared@x.org' }),
      entry('a', 'Registered', { email: 'Shared@x.org' }),
    ];
    expect(ids(planKind('missed-you', facts, roster, [], AFTER))).toEqual(['a']);
  });

  it('thank-you goes to Attended only', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered'), entry('c', 'No Show'), entry('d', 'Canceled')];
    expect(ids(planKind('thank-you', facts, roster, [], AFTER))).toEqual(['a']);
  });

  it('missed-you goes to Registered and No Show', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered'), entry('c', 'No Show'), entry('d', 'Canceled')];
    const plan = planKind('missed-you', facts, roster, [], AFTER);
    expect(plan.refusal).toBeNull();
    expect(ids(plan)).toEqual(['b', 'c']);
  });

  it('canceled or deleted event refuses every kind', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered'), entry('c', 'No Show')];
    for (const eventbriteStatus of ['canceled', 'deleted']) {
      for (const kind of ['reminder', 'thank-you', 'missed-you'] as const) {
        const plan = planKind(kind, { ...facts, eventbriteStatus }, roster, [], kind === 'reminder' ? BEFORE : AFTER);
        expect(plan.refusal).not.toBeNull();
        expect(plan.recipients).toEqual([]);
      }
    }
  });

  it('only live, started, ended and completed events may send', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered')];
    for (const eventbriteStatus of ['live', 'started', 'ended', 'completed']) {
      expect(planKind('thank-you', { ...facts, eventbriteStatus }, roster, [], AFTER).refusal, eventbriteStatus).toBeNull();
      expect(planKind('reminder', { ...facts, eventbriteStatus }, roster, [], BEFORE).refusal, eventbriteStatus).toBeNull();
    }
  });

  it('draft, null, blank and unknown statuses refuse every kind, with a clear reason', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered')];
    const cases: [string | null, RegExp][] = [['draft', /draft/], [null, /no Eventbrite status/], ['', /no Eventbrite status/], ['postponed', /postponed/], ['LIVE', /LIVE/]];
    for (const [eventbriteStatus, reason] of cases) {
      for (const kind of ['reminder', 'thank-you', 'missed-you'] as const) {
        const plan = planKind(kind, { ...facts, eventbriteStatus }, roster, [], kind === 'reminder' ? BEFORE : AFTER);
        expect(plan.refusal, String(eventbriteStatus)).toMatch(reason);
        expect(plan.recipients).toEqual([]);
      }
    }
  });

  it('canceled and deleted keep their plain wording', () => {
    for (const eventbriteStatus of ['canceled', 'deleted']) {
      expect(planKind('reminder', { ...facts, eventbriteStatus }, [entry('a', 'Registered')], [], BEFORE).refusal).toBe(`This event is ${eventbriteStatus} on Eventbrite, so no emails can be sent.`);
    }
  });

  it('null dates refuse', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered')];
    expect(planKind('reminder', { ...facts, startsAt: null }, roster, [], BEFORE).refusal).not.toBeNull();
    for (const kind of ['thank-you', 'missed-you'] as const) {
      expect(planKind(kind, { ...facts, endsAt: null }, roster, [], AFTER).refusal).not.toBeNull();
    }
  });

  it('unparseable dates refuse', () => {
    const roster = [entry('a', 'Attended'), entry('b', 'Registered')];
    expect(planKind('reminder', { ...facts, startsAt: 'soon' }, roster, [], BEFORE).refusal).not.toBeNull();
    expect(planKind('thank-you', { ...facts, endsAt: 'later' }, roster, [], AFTER).refusal).not.toBeNull();
  });

  it('one email per address, ignoring case and spaces', () => {
    const roster = [
      entry('a', 'Registered', { email: 'A@x.org' }),
      entry('b', 'Registered', { email: ' a@X.org ' }),
      entry('c', 'Registered', { email: 'c@x.org' }),
    ];
    const plan = planKind('reminder', facts, roster, [], BEFORE);
    expect(ids(plan)).toEqual(['a', 'c']);
  });

  it('an address with any Attended gets no missed-you', () => {
    const roster = [
      entry('a', 'Attended', { email: 'sam@x.org' }),
      entry('b', 'Registered', { email: 'Sam@x.org' }),
      entry('c', 'No Show', { email: 'other@x.org' }),
    ];
    expect(ids(planKind('thank-you', facts, roster, [], AFTER))).toEqual(['a']);
    expect(ids(planKind('missed-you', facts, roster, [], AFTER))).toEqual(['c']);
  });

  it('ledger rows are excluded and counted', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'Registered'), entry('c', 'Registered'), entry('d', 'Registered')];
    const ledger = [row('a', 'sent'), row('b', 'claimed'), row('c', 'failed')];
    const plan = planKind('reminder', facts, roster, ledger, BEFORE);
    expect(plan.sent).toBe(1);
    expect(plan.unresolved.map((u) => u.registrationId)).toEqual(['b', 'c']);
    expect(plan.unresolved[0]).toEqual({ registrationId: 'b', email: 'b@x.org', firstName: 'Fb', name: 'Fb L', status: 'claimed' });
    expect(plan.unresolved[1]!.status).toBe('failed');
    expect(ids(plan)).toEqual(['d']);
  });

  it('only ledger rows for this kind count', () => {
    const roster = [entry('a', 'Registered')];
    const ledger = [row('a', 'sent', 'thank-you'), row('a', 'claimed', 'missed-you')];
    const plan = planKind('reminder', facts, roster, ledger, BEFORE);
    expect(plan.sent).toBe(0);
    expect(plan.unresolved).toEqual([]);
    expect(ids(plan)).toEqual(['a']);
  });

  it('a sibling on a claimed address is not picked', () => {
    const roster = [
      entry('a', 'Registered', { email: 'sam@x.org' }),
      entry('b', 'Registered', { email: ' SAM@x.org' }),
      entry('c', 'Registered', { email: 'c@x.org' }),
    ];
    for (const status of ['claimed', 'sent', 'failed'] as const) {
      const plan = planKind('reminder', facts, roster, [row('a', status)], BEFORE);
      expect(ids(plan)).toEqual(['c']);
    }
  });

  it('a ledger row off the roster stays unresolved with blank details', () => {
    const roster = [entry('a', 'Registered')];
    const ledger = [row('gone', 'claimed'), row('gone2', 'failed'), row('gone3', 'sent')];
    const plan = planKind('reminder', facts, roster, ledger, BEFORE);
    expect(plan.unresolved).toEqual([
      { registrationId: 'gone', email: '', firstName: '', name: '', status: 'claimed' },
      { registrationId: 'gone2', email: '', firstName: '', name: '', status: 'failed' },
    ]);
    expect(plan.sent).toBe(1);
    expect(ids(plan)).toEqual(['a']);
  });

  it('a refusal still reports sent and unresolved', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'Registered')];
    const plan = planKind('reminder', facts, roster, [row('a', 'sent'), row('b', 'failed')], DURING);
    expect(plan.refusal).not.toBeNull();
    expect(plan.recipients).toEqual([]);
    expect(plan.sent).toBe(1);
    expect(plan.unresolved.map((u) => u.registrationId)).toEqual(['b']);
  });

  it('checkedIn counts eligible Attended rows on the roster, for every kind and on a refusal', () => {
    const roster = [
      entry('a', 'Attended'),
      entry('b', 'Attended'),
      entry('v', 'Attended', { role: 'Volunteer' }),
      entry('blank', 'Attended', { email: ' ' }),
      entry('r', 'Registered'),
    ];
    expect(planKind('missed-you', facts, roster, [], AFTER).checkedIn).toBe(2);
    expect(planKind('thank-you', facts, roster, [], AFTER).checkedIn).toBe(2);
    expect(planKind('reminder', facts, roster, [], AFTER).checkedIn).toBe(2);
    expect(planKind('missed-you', facts, roster, [], DURING)).toMatchObject({ refusal: expect.any(String), checkedIn: 2 });
    expect(planKind('missed-you', facts, [entry('r', 'Registered')], [], AFTER)).toMatchObject({ refusal: expect.any(String), checkedIn: 0 });
  });

  it('a recipient with a blank first name stays listed', () => {
    const roster = [entry('a', 'Registered', { firstName: '' })];
    const plan = planKind('reminder', facts, roster, [], BEFORE);
    expect(plan.recipients).toEqual([{ registrationId: 'a', email: 'a@x.org', firstName: '', name: 'Fa L' }]);
  });

  describe('per Shift', () => {
    const vf: ClassFacts = { ...facts, audienceRole: 'Volunteer' };
    const v = (id: string, attendance: string, shift: string, over: Partial<RosterEntry> = {}) => entry(id, attendance, { role: 'Volunteer', shift, ...over });

    it('facts.shift limits recipients to that Shift', () => {
      const roster = [v('a', 'Registered', 'AM'), v('b', 'Registered', 'PM')];
      expect(ids(planKind('reminder', { ...vf, shift: 'AM' }, roster, [], BEFORE))).toEqual(['a']);
      expect(ids(planKind('reminder', vf, roster, [], BEFORE))).toEqual(['a', 'b']);
    });

    it('the same address on two Shifts gets one recipient per Shift', () => {
      const roster = [v('a', 'Registered', 'AM', { email: 'x@x.org' }), v('b', 'Registered', 'PM', { email: 'x@x.org' })];
      const ledger = [row('a', 'sent')];
      expect(ids(planKind('reminder', { ...vf, shift: 'PM' }, roster, ledger, BEFORE))).toEqual(['b']);
      expect(planKind('reminder', { ...vf, shift: 'PM' }, roster, ledger, BEFORE).sent).toBe(0);
      expect(planKind('reminder', { ...vf, shift: 'AM' }, roster, ledger, BEFORE).sent).toBe(1);
    });

    it('checkedIn and the nobody-checked-in refusal count only that Shift', () => {
      const roster = [v('a', 'Attended', 'AM'), v('b', 'Registered', 'PM')];
      const am = planKind('thank-you', { ...vf, shift: 'AM' }, roster, [], AFTER);
      expect(am.checkedIn).toBe(1);
      expect(am.refusal).toBeNull();
      const pm = planKind('thank-you', { ...vf, shift: 'PM' }, roster, [], AFTER);
      expect(pm.checkedIn).toBe(0);
      expect(pm.refusal).toBe('Nobody has been checked in for this shift, so this email cannot be sent.');
    });

    it('missed-you still skips an address that attended on another Shift', () => {
      const roster = [v('a', 'Attended', 'AM', { email: 'x@x.org' }), v('b', 'Registered', 'PM', { email: 'x@x.org' }), v('c', 'Registered', 'PM')];
      // PM has nobody checked in, so use a PM attendee too.
      roster.push(v('d', 'Attended', 'PM'));
      expect(ids(planKind('missed-you', { ...vf, shift: 'PM' }, roster, [], AFTER))).toEqual(['c']);
    });

    it('a shiftConflict is the refusal and nobody is planned', () => {
      const roster = [v('a', 'Registered', 'AM')];
      const plan = planKind('reminder', { ...vf, shift: 'AM', shiftConflict: 'Shift "AM" has different times.' }, roster, [], BEFORE);
      expect(plan.refusal).toBe('Shift "AM" has different times.');
      expect(plan.recipients).toEqual([]);
    });

    it('timing refusals name the shift, not the event', () => {
      const roster = [v('a', 'Registered', 'AM'), v('b', 'Attended', 'AM')];
      const am = { ...vf, shift: 'AM' };
      expect(planKind('reminder', am, roster, [], DURING).refusal).toBe('This shift has already started, so the reminder can no longer be sent.');
      expect(planKind('thank-you', am, roster, [], DURING).refusal).toBe('This shift has not ended yet, so this email cannot be sent.');
      expect(planKind('update', am, roster, [row('a', 'sent')], new Date(ENDS), 1).refusal).toBe('This shift has ended, so an update can no longer be sent.');
      expect(planKind('reminder', vf, roster, [], DURING).refusal).toBe('This event has already started, so the reminder can no longer be sent.');
      expect(planKind('thank-you', vf, roster, [], DURING).refusal).toBe('This event has not ended yet, so this email cannot be sent.');
    });

    it('an update reaches only that Shift\'s reminded people', () => {
      const roster = [v('a', 'Registered', 'AM'), v('b', 'Registered', 'AM'), v('c', 'Registered', 'PM')];
      const ledger = [row('a', 'sent'), row('c', 'sent')];
      expect(ids(planKind('update', { ...vf, shift: 'AM' }, roster, ledger, BEFORE, 1))).toEqual(['a']);
      expect(ids(planKind('update', { ...vf, shift: 'PM' }, roster, ledger, BEFORE, 1))).toEqual(['c']);
      expect(ids(planKind('update', vf, roster, ledger, BEFORE, 1))).toEqual(['a', 'c']);
    });

    it('another Shift can send the same update round, and its counts are its own', () => {
      const roster = [v('a', 'Registered', 'AM'), v('c', 'Registered', 'PM')];
      const ledger = [row('a', 'sent'), row('c', 'sent'), row('a', 'sent', 'update', 1)];
      const pm = planKind('update', { ...vf, shift: 'PM' }, roster, ledger, BEFORE, 1);
      expect(ids(pm)).toEqual(['c']);
      expect(pm.sent).toBe(0);
      expect(planKind('update', { ...vf, shift: 'AM' }, roster, ledger, BEFORE, 1)).toMatchObject({ recipients: [], sent: 1 });
    });

    it('a person reminded on another Shift is not sent this Shift\'s update', () => {
      const roster = [v('a', 'Registered', 'AM', { email: 'x@x.org' }), v('b', 'Registered', 'PM', { email: 'x@x.org' })];
      expect(ids(planKind('update', { ...vf, shift: 'PM' }, roster, [row('a', 'sent')], BEFORE, 1))).toEqual([]);
    });

    it('without a shift, plans as before', () => {
      const roster = [entry('a', 'Registered'), entry('b', 'Registered', { email: 'a@x.org' })];
      const plain = planKind('reminder', facts, roster, [row('zz', 'sent')], BEFORE);
      expect(ids(plain)).toEqual(['a']);
      expect(plain.sent).toBe(1);
      expect(planKind('reminder', { ...facts, shiftConflict: null }, roster, [], BEFORE).refusal).toBeNull();
    });
  });
});

describe('planKind update', () => {
  it('update goes to Registered people whose reminder was sent', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'Registered')];
    const plan = planKind('update', facts, roster, [row('a', 'sent')], BEFORE, 1);
    expect(plan.refusal).toBeNull();
    expect(ids(plan)).toEqual(['a']);
  });

  it('update skips a reminded registration no longer Registered', () => {
    const roster = [entry('a', 'Canceled'), entry('b', 'Attended')];
    expect(ids(planKind('update', facts, roster, [row('a', 'sent'), row('b', 'sent')], BEFORE, 1))).toEqual([]);
  });

  it('update reaches a shared address once', () => {
    const roster = [entry('a', 'Registered', { email: 'Same@x.org' }), entry('b', 'Registered', { email: ' same@x.org ' })];
    expect(ids(planKind('update', facts, roster, [row('a', 'sent')], BEFORE, 1))).toEqual(['a']);
  });

  it('a shared address reminded on its second registration still gets the update once', () => {
    const roster = [entry('a', 'Registered', { email: 'same@x.org' }), entry('b', 'Registered', { email: 'same@x.org' })];
    expect(ids(planKind('update', facts, roster, [row('b', 'sent')], BEFORE, 1))).toEqual(['a']);
  });

  it('update skips reminders that are only claimed or failed', () => {
    const roster = [entry('a', 'Registered'), entry('b', 'Registered')];
    expect(ids(planKind('update', facts, roster, [row('a', 'claimed'), row('b', 'failed')], BEFORE, 1))).toEqual([]);
  });

  it('update skips people outside the audience', () => {
    const roster = [entry('v', 'Registered', { role: 'Volunteer' })];
    expect(ids(planKind('update', facts, roster, [row('v', 'sent')], BEFORE, 1))).toEqual([]);
  });

  it('update rounds are independent', () => {
    const roster = [entry('a', 'Registered')];
    const ledger = [row('a', 'sent'), row('a', 'sent', 'update', 1)];
    expect(ids(planKind('update', facts, roster, ledger, BEFORE, 2))).toEqual(['a']);
    expect(planKind('update', facts, roster, ledger, BEFORE, 1)).toMatchObject({ recipients: [], sent: 1 });
    expect(planKind('update', facts, roster, ledger, BEFORE, 2).sent).toBe(0);
  });

  it('update rows do not count as reminders', () => {
    const roster = [entry('a', 'Registered')];
    expect(ids(planKind('reminder', facts, roster, [row('a', 'sent', 'update', 1)], BEFORE))).toEqual(['a']);
  });

  it('update allowed after start, refused at end', () => {
    const roster = [entry('a', 'Registered')];
    const ledger = [row('a', 'sent')];
    expect(planKind('update', facts, roster, ledger, DURING, 1).refusal).toBeNull();
    expect(planKind('update', facts, roster, ledger, new Date(ENDS), 1)).toMatchObject({ refusal: 'This event has ended, so an update can no longer be sent.', recipients: [] });
    expect(planKind('update', { ...facts, endsAt: null }, roster, ledger, BEFORE, 1).refusal).toBe('This event has no end time, so an update cannot be sent.');
    expect(planKind('update', { ...facts, eventbriteStatus: 'canceled' }, roster, ledger, BEFORE, 1).refusal).toBe('This event is canceled on Eventbrite, so no emails can be sent.');
  });

  it('latestUpdate is the highest update round, 0 for none', () => {
    expect(latestUpdate([row('a', 'sent')])).toBe(0);
    expect(latestUpdate([row('a', 'sent', 'update', 1), row('b', 'failed', 'update', 3)])).toBe(3);
  });
});
