import { describe, it, expect } from 'vitest';
import { eventNameForEmail, FALLBACK_EVENT_NAME, MAX_EVENT_NAME_LENGTH } from './eventName';

describe('eventNameForEmail', () => {
  it('passes an ordinary event name through', () => {
    expect(eventNameForEmail('Fall Festival')).toBe('Fall Festival');
    expect(eventNameForEmail("St. Patrick's Day Ride & Rally (2027)")).toBe("St. Patrick's Day Ride & Rally (2027)");
    expect(eventNameForEmail('Calif. Ave. Farmers’ Market, 9 a.m.')).toBe('Calif. Ave. Farmers’ Market, 9 a.m.');
    expect(eventNameForEmail('Viva CalleSJ v2.0')).toBe('Viva CalleSJ v2.0');
  });

  it('collapses control characters and runs of spaces to one space', () => {
    expect(eventNameForEmail('Fall\r\nBcc: x\t Festival  2027')).toBe('Fall Bcc: x Festival 2027');
  });

  it('falls back to a generic phrase for a blank name', () => {
    expect(eventNameForEmail('  \n ')).toBe(FALLBACK_EVENT_NAME);
  });

  it.each([
    'Gala. Confirm your payment at https://example.test/pay',
    'Gala HTTP://EXAMPLE.TEST',
    'see www.example.test today',
    'Gala - visit example.test/login now',
    'Gala example.co.uk',
    'write to someone@example.test',
    'Gala at 203.0.113.7/pay',
    'ftp://example.test',
  ])('falls back to a generic phrase when the name carries a link or address: %s', (name) => {
    expect(eventNameForEmail(name)).toBe(FALLBACK_EVENT_NAME);
  });

  it('cuts a long name at a word boundary within the cap and marks the cut', () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const out = eventNameForEmail(long);
    expect(out.length).toBeLessThanOrEqual(MAX_EVENT_NAME_LENGTH);
    expect(out.endsWith('…')).toBe(true);
    expect(long.startsWith(out.slice(0, -1))).toBe(true);
    expect(out.slice(0, -1).endsWith(' ')).toBe(false);
  });

  it('cuts a long name with no spaces at the cap', () => {
    const out = eventNameForEmail('x'.repeat(500));
    expect(out.length).toBe(MAX_EVENT_NAME_LENGTH);
    expect(out.endsWith('…')).toBe(true);
  });

  it('leaves a name exactly at the cap alone', () => {
    const name = 'y'.repeat(MAX_EVENT_NAME_LENGTH);
    expect(eventNameForEmail(name)).toBe(name);
  });
});
