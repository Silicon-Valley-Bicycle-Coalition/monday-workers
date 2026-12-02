import { describe, it, expect } from 'vitest';
import { validateConfig } from './config';

const address = { street: 'addr_street', city: 'addr_city', state: 'addr_state', zip: 'addr_zip' };

function fixture() {
  return {
    monday: {
      apiUrl: 'https://api.monday.com/v2',
      sources: [
        { kind: 'person', boardId: 101, latColumn: 'lat', lngColumn: 'lng', nameColumn: null, nearbyColumn: 'nearby', address },
        { kind: 'historical', boardId: 102, latColumn: 'lat', lngColumn: 'lng', nameColumn: null, nearbyColumn: 'nearby', address: null },
        { kind: 'organization', boardId: 103, latColumn: 'lat', lngColumn: 'lng', nameColumn: null, nearbyColumn: null, address },
      ],
      resultsWorkspaceIds: [7],
      eventsBoardId: 104,
      eventsAddressColumn: 'location',
    },
    osm: { nominatimUrl: 'https://nominatim.example', overpassUrls: ['https://overpass.example'], userAgent: 'svbc-nearby-search (test)' },
    serviceArea: [36.89, -122.53, 37.71, -121.2],
    access: { teamDomain: 'svbc.cloudflareaccess.com', aud: 'aud-tag', allowedEmailDomain: 'bikesiliconvalley.org' },
    geocode: { censusUrl: 'https://census.example', perRun: 200 },
  };
}

describe('validateConfig', () => {
  it('accepts a complete config', () => {
    const config = validateConfig(fixture());
    expect(config.monday.sources.map((s) => s.kind)).toEqual(['person', 'historical', 'organization']);
    expect(config.serviceArea).toEqual([36.89, -122.53, 37.71, -121.2]);
  });

  it('accepts an address with no State column', () => {
    const raw = fixture() as any;
    raw.monday.sources[0].address = { ...address, state: null };
    expect(validateConfig(raw).monday.sources[0]!.address?.state).toBeNull();
  });

  it('rejects a REPLACE_WITH_COLUMN_ID column', () => {
    const raw = fixture();
    raw.monday.sources[0]!.latColumn = 'REPLACE_WITH_COLUMN_ID';
    expect(() => validateConfig(raw)).toThrow('placeholder');
  });

  it('rejects an empty overpassUrls list', () => {
    const raw = fixture() as any;
    raw.osm.overpassUrls = [];
    expect(() => validateConfig(raw)).toThrow('osm.overpassUrls');
  });

  it('rejects a null board id (an unwired board)', () => {
    const raw = fixture() as any;
    raw.monday.sources[1].boardId = null;
    expect(() => validateConfig(raw)).toThrow('boardId');
  });

  it('rejects a serviceArea whose south is not below north', () => {
    const raw = fixture();
    raw.serviceArea = [37.8, -122.7, 36.9, -121.5];
    expect(() => validateConfig(raw)).toThrow('south');
    raw.serviceArea = [37.0, -122.7, 37.0, -121.5];
    expect(() => validateConfig(raw)).toThrow('south');
  });

  it('rejects a serviceArea whose west is not below east', () => {
    const raw = fixture();
    raw.serviceArea = [36.9, -121.5, 37.8, -122.7];
    expect(() => validateConfig(raw)).toThrow('west');
  });

  it.each(['person', 'historical', 'organization'])('rejects sources missing the %s board', (kind) => {
    const raw = fixture();
    raw.monday.sources = raw.monday.sources.filter((s) => s.kind !== kind);
    expect(() => validateConfig(raw)).toThrow(`no ${kind} board`);
  });

  it.each(['person', 'historical', 'organization'])('rejects more than one %s board', (kind) => {
    const raw = fixture();
    const dup = { ...raw.monday.sources.find((s) => s.kind === kind)!, boardId: 199 };
    raw.monday.sources = [...raw.monday.sources, dup];
    expect(() => validateConfig(raw)).toThrow(`more than one ${kind} board`);
  });

  it('accepts nearbyColumn null only for organization', () => {
    const raw = fixture() as any;
    expect(() => validateConfig(raw)).not.toThrow();
    raw.monday.sources[0].nearbyColumn = null;
    expect(() => validateConfig(raw)).toThrow('only for organization');
    raw.monday.sources[0].nearbyColumn = 'nearby';
    raw.monday.sources[1].nearbyColumn = null;
    expect(() => validateConfig(raw)).toThrow('only for organization');
  });

  it.each(['https://svbc.cloudflareaccess.com', 'svbc.cloudflareaccess.com/', 'evil.example', 'svbc.cloudflareaccess.com.evil.example', 'cloudflareaccess.com', 'SVBC.cloudflareaccess.com'])(
    'rejects access.teamDomain %s',
    (teamDomain) => {
      const raw = fixture();
      raw.access.teamDomain = teamDomain;
      expect(() => validateConfig(raw)).toThrow('access.teamDomain');
    },
  );

  it.each(['@bikesiliconvalley.org', 'BikeSiliconValley.org', 'localhost', ''])('rejects access.allowedEmailDomain %j', (domain) => {
    const raw = fixture();
    raw.access.allowedEmailDomain = domain;
    expect(() => validateConfig(raw)).toThrow('access.allowedEmailDomain');
  });
});
