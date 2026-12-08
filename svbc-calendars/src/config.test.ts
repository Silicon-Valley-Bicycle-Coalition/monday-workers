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

  it('rejects an unknown adapter name', () => {
    expect(() => validateConfig({ sources: [{ id: 'x', name: 'X', committeeName: 'X', adapter: 'bogus' }] })).toThrow(
      'config: sources[0].adapter must be one of legistar, civicplus, caltrainBatac, iqm2, eventbrite'
    );
  });

  it('rejects a non-array sources key', () => {
    expect(() => validateConfig({ sources: 'nope' })).toThrow('config: missing required key "sources" (array)');
  });
});
