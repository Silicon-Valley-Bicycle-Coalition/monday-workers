import { describe, expect, it } from 'vitest';
import production from '../config/svbc.json';
import { validateConfig } from './config';
import type { Registration } from './count';
import type { EventRow, ReportMondayClient, TrackerRow } from './monday/client';
import { parseCountRequest, runCount, selectEvents, type CountRequest } from './report';

const config = validateConfig(production);

const event = (id: string, date: string | null, program = 'Public', status: string | null = 'Completed'): EventRow => ({ id, name: `E${id}`, date, program, status });
const row = (eventIds: string[], funder: string, status: string | null = 'Done'): TrackerRow => ({ itemId: `t${eventIds.join('')}${funder}`, eventIds, funder, status });
const classes = (funders: string[]): CountRequest => ({ from: '2026-01-01', to: '2026-12-31', mode: 'classes', funders });

describe('parseCountRequest', () => {
  it('accepts a classes request and drops duplicate funders', () => {
    expect(parseCountRequest({ from: '2026-01-01', to: '2026-06-30', mode: 'classes', funders: ['VTA', 'VTA', 'SMC'] }, config))
      .toEqual({ from: '2026-01-01', to: '2026-06-30', mode: 'classes', funders: ['VTA', 'SMC'] });
  });

  it('refuses bad dates, a reversed range, unknown labels and empty picks', () => {
    expect(parseCountRequest({ from: '2026-1-1', to: '2026-06-30', mode: 'classes', funders: ['VTA'] }, config)).toBe('From must be a date');
    expect(parseCountRequest({ from: '2026-07-01', to: '2026-06-30', mode: 'classes', funders: ['VTA'] }, config)).toBe('From must be on or before To');
    expect(parseCountRequest({ from: '2026-01-01', to: '2026-06-30', mode: 'classes', funders: ['Nope'] }, config)).toBe('Unknown funder');
    expect(parseCountRequest({ from: '2026-01-01', to: '2026-06-30', mode: 'programs', programs: [] }, config)).toBe('Pick at least one program');
    expect(parseCountRequest({ from: '2026-01-01', to: '2026-06-30', mode: 'other' }, config)).toBe('mode must be classes or programs');
    expect(parseCountRequest(null, config)).toBe('expected a JSON object');
  });
});

describe('selectEvents', () => {
  const events = [event('1', '2026-03-01'), event('2', '2026-04-01'), event('3', '2025-12-31'), event('4', '2026-05-01', 'Public', 'Canceled'), event('5', null), event('6', '2026-06-01', 'Private')];

  it('classes: tracker-linked events of the chosen funders, in range, not cancelled', () => {
    const tracker = [row(['1'], 'VTA'), row(['2'], 'SMC'), row(['3'], 'VTA'), row(['4'], 'VTA'), row(['5'], 'VTA'), row(['6'], 'VTA', 'Cancelled')];
    expect(selectEvents(classes(['VTA']), config, events, tracker).map((e) => e.id)).toEqual(['1']);
  });

  it('an event linked from two tracker rows takes both funders', () => {
    const tracker = [row(['1'], 'VTA'), row(['1'], 'SMC')];
    expect(selectEvents(classes(['VTA', 'SMC']), config, events, tracker)).toEqual([{ id: '1', name: 'E1', date: '2026-03-01', funders: ['SMC', 'VTA'] }]);
  });

  it('programs: by Program label, ignoring the tracker', () => {
    const request: CountRequest = { from: '2026-01-01', to: '2026-12-31', mode: 'programs', programs: ['Private'] };
    expect(selectEvents(request, config, events, []).map((e) => e.id)).toEqual(['6']);
  });
});

describe('runCount', () => {
  it('reads registrations only for the selected events and skips the read when there are none', async () => {
    const asked: string[][] = [];
    const regs: Registration[] = [{ id: 'r1', eventId: '1', attendance: 'Attended', role: 'Participant', personId: null, email: 'a@e.org', name: 'A', zip: null }];
    const monday: ReportMondayClient = {
      readEvents: async () => [event('1', '2026-03-01')],
      readTracker: async () => [row(['1'], 'VTA')],
      readRegistrations: async (ids) => { asked.push(ids); return regs; },
    };
    expect((await runCount(classes(['VTA']), config, monday)).attendees.unique).toBe(1);
    expect(await runCount(classes(['SRP']), config, monday)).toMatchObject({ attendees: { unique: 0 }, events: [] });
    expect(asked).toEqual([['1']]);
  });
});
