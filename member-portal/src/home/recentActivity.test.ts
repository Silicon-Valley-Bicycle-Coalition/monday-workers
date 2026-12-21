import { describe, it, expect } from 'vitest';
import { recentTabs, windowStart } from './recentActivity';

const TODAY = '2027-01-10';
const donor = (over: Record<string, unknown> = {}) => ({ id: 'd1', donations: [], memberSince: '', ...over }) as never;

describe('recentTabs', () => {
  it('starts the window 90 days back', () => {
    expect(windowStart(TODAY, 90)).toBe('2026-10-12');
  });

  it('badges nothing with no dated activity', () => {
    expect(recentTabs({ donors: [donor()], volunteerHistory: null, events: null }, TODAY, 90).size).toBe(0);
  });

  it('badges giving for a gift in the window, not one before it or in the future', () => {
    const tabs = (date: string) => recentTabs({ donors: [donor({ donations: [{ date, amount: '25', description: '' }] })], volunteerHistory: null, events: null }, TODAY, 90);
    expect(tabs('2026-10-12').has('giving')).toBe(true);
    expect(tabs('2026-10-11').has('giving')).toBe(false);
    expect(tabs('2027-02-01').has('giving')).toBe(false);
  });

  it('badges benefits for a membership that started in the window', () => {
    expect(recentTabs({ donors: [donor({ memberSince: '2026-12-01' })], volunteerHistory: null, events: null }, TODAY, 90).has('benefits')).toBe(true);
  });

  it('badges volunteering for an upcoming sign-up or a recent completed shift', () => {
    const upcoming = { d1: { shifts: [], totalHours: 0, upcoming: [{ date: '2027-03-01', hours: '', job: 'x', status: 'RSVP' }] } };
    const recentShift = { d1: { shifts: [{ date: '2026-12-20', hours: '3', job: 'x', status: 'Completed' }], totalHours: 3 } };
    const oldShift = { d1: { shifts: [{ date: '2026-01-20', hours: '3', job: 'x', status: 'Completed' }], totalHours: 3 } };
    expect(recentTabs({ donors: [donor()], volunteerHistory: upcoming, events: null }, TODAY, 90).has('volunteering')).toBe(true);
    expect(recentTabs({ donors: [donor()], volunteerHistory: recentShift, events: null }, TODAY, 90).has('volunteering')).toBe(true);
    expect(recentTabs({ donors: [donor()], volunteerHistory: oldShift, events: null }, TODAY, 90).has('volunteering')).toBe(false);
  });

  it('badges events for an upcoming registration or a recent past one', () => {
    const listing = (upcoming: unknown[], past: unknown[]) => ({ d1: { donorId: 'd1', donorName: 'P', upcoming, past } }) as never;
    const reg = (eventDate: string) => ({ registrationName: 'r', eventName: 'e', eventDate, attended: true });
    expect(recentTabs({ donors: [donor()], volunteerHistory: null, events: listing([reg('2027-02-01')], []) }, TODAY, 90).has('events')).toBe(true);
    expect(recentTabs({ donors: [donor()], volunteerHistory: null, events: listing([], [reg('2026-11-01')]) }, TODAY, 90).has('events')).toBe(true);
    expect(recentTabs({ donors: [donor()], volunteerHistory: null, events: listing([], [reg('2025-11-01')]) }, TODAY, 90).has('events')).toBe(false);
  });
});
