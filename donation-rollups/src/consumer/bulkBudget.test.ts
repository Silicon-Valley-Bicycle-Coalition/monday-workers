import { describe, it, expect, vi, afterEach } from 'vitest';
import { BulkBudget, READ_TTL_MS } from './bulkBudget';

const at = (iso: string) => new Date(iso);
// 2026-12-15T21:00:00Z is 3 hours (10,800 s) before midnight UTC.
const EVENING = '2026-12-15T21:00:00Z';
// Holds land on midnight exactly; the spread has its own test.
const NO_SPREAD = () => 0;

afterEach(() => vi.restoreAllMocks());

describe('BulkBudget', () => {
  it('lets bulk work run while usage is under the share', async () => {
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 5_999 });
    expect(await new BulkBudget(NO_SPREAD).delaySeconds(read, 0.6, at(EVENING))).toBeNull();
  });

  it('holds bulk work to midnight UTC once usage reaches the share', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 6_000 });
    expect(await new BulkBudget(NO_SPREAD).delaySeconds(read, 0.6, at(EVENING))).toBe(10_800);
  });

  it('reads Monday at most once a minute', async () => {
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 100 });
    const budget = new BulkBudget(NO_SPREAD);
    await budget.delaySeconds(read, 0.6, at('2026-12-15T21:00:00Z'));
    await budget.delaySeconds(read, 0.6, at('2026-12-15T21:00:30Z'));
    expect(read).toHaveBeenCalledTimes(1);
    await budget.delaySeconds(read, 0.6, new Date(at('2026-12-15T21:00:00Z').getTime() + READ_TTL_MS));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('once closed, stays closed for the rest of the UTC day without reading again, and reopens the next day', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 9_000 });
    const budget = new BulkBudget(NO_SPREAD);
    expect(await budget.delaySeconds(read, 0.6, at(EVENING))).toBe(10_800);
    expect(await budget.delaySeconds(read, 0.6, at('2026-12-15T23:00:00Z'))).toBe(3_600);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue({ total: 10_000, consumption: 50 });
    expect(await budget.delaySeconds(read, 0.6, at('2026-12-16T00:05:00Z'))).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('caps the hold at Queues\' 12 hours early in the day', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 9_000 });
    expect(await new BulkBudget(NO_SPREAD).delaySeconds(read, 0.6, at('2026-12-15T02:00:00Z'))).toBe(43_200);
  });

  it('spreads holds over the first hours after midnight, not all at 00:00', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn().mockResolvedValue({ total: 10_000, consumption: 9_000 });
    const random = vi.fn().mockReturnValueOnce(0.5).mockReturnValueOnce(0.25);
    const budget = new BulkBudget(random);
    // 3 h to midnight, plus half of the 6 h spread; then the closed-gate path draws its own.
    expect(await budget.delaySeconds(read, 0.6, at(EVENING))).toBe(10_800 + 3 * 3600);
    expect(await budget.delaySeconds(read, 0.6, at(EVENING))).toBe(10_800 + 1.5 * 3600);
  });

  it('fails open when the read throws or returns nothing usable, logging the failure once', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const budget = new BulkBudget(NO_SPREAD);
    const failing = vi.fn().mockRejectedValue(new Error('not authorized'));
    expect(await budget.delaySeconds(failing, 0.6, at('2026-12-15T21:00:00Z'))).toBeNull();
    expect(await budget.delaySeconds(failing, 0.6, at('2026-12-15T21:05:00Z'))).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    for (const reading of [null, { total: 0, consumption: 0 }]) {
      expect(await new BulkBudget(NO_SPREAD).delaySeconds(vi.fn().mockResolvedValue(reading), 0.6, at(EVENING))).toBeNull();
    }
  });
});
