import { describe, it, expect } from 'vitest';
import { buildListing, buildListingHtml } from './listing';
import type { CalendarsConfig } from './types';

const CONFIG: CalendarsConfig = {
  sources: [
    { id: 'santa-clara', name: 'Santa Clara', committeeName: 'Santa Clara BPAC', adapter: 'legistar', client: 'santaclara', bodyId: 232 },
    { id: 'eventbrite-public-events', name: 'SVBC Public Events', committeeName: 'SVBC Events — Public Events', adapter: 'eventbrite', organizerId: '123' },
  ],
};

const WITH_TEAM: CalendarsConfig = {
  sources: [
    ...CONFIG.sources,
    { id: 'san-jose-team', name: 'San Jose Local Team', committeeName: 'San Jose Local Team', adapter: 'googleCalendar', calendarId: 'abc@group.calendar.google.com' },
  ],
};

describe('buildListing', () => {
  it('splits committee sources from Eventbrite sources', () => {
    const listing = buildListing(CONFIG, 'https://committees.bikesiliconvalley.org');
    expect(listing.committees).toEqual([{ id: 'santa-clara', label: 'Santa Clara', href: 'https://committees.bikesiliconvalley.org/calendars/santa-clara.ics' }]);
    expect(listing.events).toEqual([{ id: 'eventbrite-public-events', label: 'SVBC Events — Public Events', href: 'https://committees.bikesiliconvalley.org/calendars/eventbrite-public-events.ics' }]);
  });
});

describe('buildListing with a Local Team calendar', () => {
  it('lists it under teams, not committees', () => {
    const listing = buildListing(WITH_TEAM, 'https://committees.bikesiliconvalley.org');
    expect(listing.committees.map((r) => r.id)).toEqual(['santa-clara']);
    expect(listing.teams).toEqual([{ id: 'san-jose-team', label: 'San Jose Local Team', href: 'https://committees.bikesiliconvalley.org/calendars/san-jose-team.ics' }]);
  });
});

describe('buildListingHtml', () => {
  it('shows the Local Team section only when there is a team calendar', () => {
    expect(buildListingHtml(buildListing(CONFIG, 'https://x.test'), '')).not.toContain('Local Team Calendars');
    const html = buildListingHtml(buildListing(WITH_TEAM, 'https://x.test'), '');
    expect(html).toContain('<h2>Local Team Calendars</h2>');
    expect(html).toContain('San Jose Local Team');
  });

  it('renders both sections with escaped, linked hrefs', () => {
    const listing = buildListing(CONFIG, 'https://committees.bikesiliconvalley.org');
    const html = buildListingHtml(listing, '');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Santa Clara');
    expect(html).toContain('href="https://committees.bikesiliconvalley.org/calendars/santa-clara.ics"');
    expect(html).not.toContain('cloudflareinsights.com');
  });

  it('includes the Web Analytics beacon when a token is configured', () => {
    const html = buildListingHtml(buildListing(CONFIG, 'https://committees.bikesiliconvalley.org'), 'wa-token-123');
    expect(html).toContain('cloudflareinsights.com/beacon.min.js');
    expect(html).toContain('wa-token-123');
  });
});
