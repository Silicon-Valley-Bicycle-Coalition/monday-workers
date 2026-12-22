import { test } from 'node:test';
import assert from 'node:assert/strict';
import { funderFromName, parseReview, propose, toTsv, HEADER } from './backfill-tracker.mjs';

test('funder from the event name', () => {
  assert.equal(funderFromName('Winter Biking Class (VTA)'), 'VTA');
  assert.equal(funderFromName('2023-01-10 VTA and SVBC Winter Biking'), 'VTA');
  assert.equal(funderFromName('2023-07-29 Biking Basics (VTA & SVBC)'), 'VTA');
  assert.equal(funderFromName('2024-04-16 Biking Basics - Classroom (VTA )'), 'VTA');
  assert.equal(funderFromName('VTA and SVBC Hybrid Class Test Event'), null);
  assert.equal(funderFromName('E-Bike Basics (Commute.org TA C/CAG)'), 'SMC');
  assert.equal(funderFromName('Adults and  Teens (14+) Learn to Ride Class (Commute.org + TA + C/CAG)'), 'SMC');
  assert.equal(funderFromName('LyftBike Bikeshare Basics'), 'Lyft');
  assert.equal(funderFromName('Get Ready for BTWD (SRP)'), 'SRP');
  assert.equal(funderFromName('16th Silicon Valley Bike Summit'), null);
  assert.equal(funderFromName('Volunteer: Free Bike Repair + Safety Check (VTA)'), null);
});

const ev = (id, date, name, program = 'Public', status = 'Completed') => ({ id, date, name, program, status });

test('propose: Public/Private in range, not cancelled, not already linked; skip rows flagged', () => {
  const events = [
    ev('1', '2026-02-12', 'Winter Biking (VTA)'),
    ev('2', '2026-03-05', 'Membership Party'),
    ev('3', '2026-04-01', 'Smart Cycling (VTA)', 'Volunteering'),
    ev('4', '2026-05-01', 'Bike Commuting (VTA)', 'Public', 'Canceled'),
    ev('5', '2026-06-01', 'E-Bike Basics (VTA)'),
    ev('6', '2026-10-01', 'Too late (VTA)'),
    ev('7', '2025-12-13', 'Biking Basics On-Bike (VTA)', 'Private'),
  ];
  const rows = propose(events, new Set(['5']), { from: '2025-01-01', to: '2026-09-27', skipStatusLabels: ['Canceled'] });
  assert.deepEqual(rows.map((r) => [r.event_id, r.action, r.funder]), [['7', 'create', 'VTA'], ['1', 'create', 'VTA'], ['2', 'skip', '']]);
  assert.equal(rows[0].tracker_name, '2025-12-13 Biking Basics On-Bike (VTA)');
});

test('propose: an Events item already named for its day gets the date once', () => {
  const rows = propose([ev('8', '2025-02-22', '2025-02-22 Winter Biking Class (Commute.org + TA + C/CAG)')], new Set(), { from: '2025-01-01', to: '2025-10-22', skipStatusLabels: [] });
  assert.equal(rows[0].tracker_name, '2025-02-22 Winter Biking Class (Commute.org + TA + C/CAG)');
  assert.equal(rows[0].funder, 'SMC');
});

test('review round trip: only create rows, checked', () => {
  const rows = propose([ev('1', '2026-02-12', 'Winter\tBiking (VTA)'), ev('2', '2026-03-05', 'Party')], new Set(), { from: '2026-01-01', to: '2026-12-31', skipStatusLabels: [] });
  const tsv = toTsv(rows);
  assert.equal(tsv.split('\n')[0], HEADER.join('\t'));
  const parsed = parseReview(tsv, ['VTA', 'SMC']);
  assert.deepEqual(parsed.map((r) => [r.event_id, r.funder, r.tracker_name]), [['1', 'VTA', '2026-02-12 Winter Biking (VTA)']]);

  const edited = tsv.replace('skip\t2\t2026-03-05\t', 'create\t2\t2026-03-05\tSMC');
  assert.equal(parseReview(edited, ['VTA', 'SMC']).length, 2);
  assert.throws(() => parseReview(tsv.replace('create', 'maybe'), ['VTA']), /action must be create or skip/);
  assert.throws(() => parseReview(tsv.replace('\tVTA\t', '\tNope\t'), ['VTA']), /funder must be one of/);
  assert.throws(() => parseReview('bad header\n', ['VTA']), /header/);
});
