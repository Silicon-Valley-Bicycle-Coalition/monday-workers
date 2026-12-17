import { describe, it, expect } from 'vitest';
import { validateConfig } from './config';

describe('validateConfig', () => {
  it('accepts a valid mixed-adapter config', () => {
    const raw = {
      sources: [
        { id: 'santa-clara', name: 'Santa Clara', committeeName: 'BPAC', adapter: 'legistar', client: 'santaclara', bodyId: 232 },
        { id: 'campbell', name: 'Campbell', committeeName: 'BPAC', adapter: 'civicplus', domain: 'www.campbellca.gov', catId: 32 },
        { id: 'caltrain-batac', name: 'Caltrain', committeeName: 'BATAC', adapter: 'caltrainBatac', pageUrl: 'https://example.com', titleFilter: 'BATAC' },
        { id: 'eventbrite-public-events', name: 'SVBC Public Events', committeeName: 'SVBC Events', adapter: 'eventbrite', organizerId: '123' },
      ],
    };
    const config = validateConfig(raw);
    expect(config.sources).toHaveLength(4);
    expect(config.sources[3]).toEqual({
      id: 'eventbrite-public-events',
      name: 'SVBC Public Events',
      committeeName: 'SVBC Events',
      adapter: 'eventbrite',
      organizerId: '123',
    });
  });

  it('accepts an iqm2 source and requires its board', () => {
    const iqm2 = { id: 'vta-bpac', name: 'VTA', committeeName: 'BPAC', adapter: 'iqm2', domain: 'santaclaravta.iqm2.com', board: 'BPAC' };
    expect(validateConfig({ sources: [iqm2] }).sources[0]).toEqual(iqm2);
    expect(() => validateConfig({ sources: [{ ...iqm2, board: '' }] })).toThrow('config: sources[0].board must be a non-empty string');
  });

  it('accepts a googleCalendar source and requires its calendarId', () => {
    const source = { id: 'sj-team', name: 'San Jose Local Team', committeeName: 'San Jose Local Team', adapter: 'googleCalendar', calendarId: 'abc@group.calendar.google.com' };
    expect(validateConfig({ sources: [source] }).sources[0]).toEqual(source);
    expect(() => validateConfig({ sources: [{ ...source, calendarId: '' }] })).toThrow('config: sources[0].calendarId must be a non-empty string');
  });

  it('accepts a legistar source with a fallback page, and checks it (GH#310)', () => {
    const base = { id: 'bart', name: 'BART', committeeName: 'BBATF', adapter: 'legistar', client: 'bart', bodyId: 182 };
    const bart = { ...base, fallback: { adapter: 'bartAdvisoryPage', pageUrl: 'https://www.bart.gov/about/bod/advisory/bicycle', meetingTime: '6:00 PM', location: 'Zoom' } };
    const cupertino = { ...base, fallback: { adapter: 'openCitiesMeetings', pageUrl: 'https://www.cupertino.gov/commission' } };
    expect(validateConfig({ sources: [bart] }).sources[0]).toEqual(bart);
    expect(validateConfig({ sources: [cupertino] }).sources[0]).toEqual(cupertino);
    expect(validateConfig({ sources: [base] }).sources[0]).not.toHaveProperty('fallback');

    expect(() => validateConfig({ sources: [{ ...base, fallback: 'https://www.bart.gov' }] })).toThrow('config: sources[0].fallback must be an object');
    expect(() => validateConfig({ sources: [{ ...base, fallback: { ...bart.fallback, adapter: 'bogus' } }] })).toThrow(
      'config: sources[0].fallback.adapter must be one of bartAdvisoryPage, openCitiesMeetings'
    );
    expect(() => validateConfig({ sources: [{ ...base, fallback: { ...cupertino.fallback, pageUrl: 'http://www.cupertino.gov' } }] })).toThrow(
      'config: sources[0].fallback.pageUrl must be an https URL'
    );
    expect(() => validateConfig({ sources: [{ ...base, fallback: { ...bart.fallback, meetingTime: '18:00' } }] })).toThrow(
      'config: sources[0].fallback.meetingTime must be a time like "6:00 PM"'
    );
  });

  it('rejects an unknown adapter name', () => {
    expect(() => validateConfig({ sources: [{ id: 'x', name: 'X', committeeName: 'X', adapter: 'bogus' }] })).toThrow(
      'config: sources[0].adapter must be one of legistar, civicplus, caltrainBatac, iqm2, eventbrite, googleCalendar'
    );
  });

  it('rejects a non-array sources key', () => {
    expect(() => validateConfig({ sources: 'nope' })).toThrow('config: missing required key "sources" (array)');
  });
});
