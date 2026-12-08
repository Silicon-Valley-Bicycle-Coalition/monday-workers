import { describe, it, expect } from 'vitest';
import { COLUMN_SPECS, boardDescription, planBoard, resultsBlock } from './email-results-board-lib.mjs';

const LABELS = ['Welcome: day after', 'Renewal: day of'];
const titles = (plan) => plan.create.map((c) => c.title);

describe('planBoard', () => {
  it('plans every column for an empty board', () => {
    const plan = planBoard([], { labels: LABELS });
    expect(titles(plan)).toEqual(COLUMN_SPECS.map((c) => c.title));
    expect(plan.create.length).toBe(14);
    expect(plan.wrongType).toEqual([]);
  });

  it('matches a marked title through bareTitle, so Sent is not planned again', () => {
    const plan = planBoard([{ id: 'numbers1', title: '🔒 Sent', type: 'numbers' }], { labels: LABELS });
    expect(titles(plan).includes('Sent')).toBe(false);
    expect(plan.create.length).toBe(13);
  });

  it('reports a right-titled column of the wrong type instead of duplicating it', () => {
    const plan = planBoard([{ id: 'text1', title: 'Sent', type: 'text' }], { labels: LABELS });
    expect(titles(plan).includes('Sent')).toBe(false);
    expect(plan.wrongType).toEqual([{ id: 'text1', title: 'Sent', have: 'text', want: 'numbers' }]);
  });

  it('gives the Email status column one label per stewardship email', () => {
    const email = planBoard([], { labels: LABELS }).create.find((c) => c.title === 'Email');
    expect(email.type).toBe('status');
    expect(email.settings.labels.map((l) => l.label)).toEqual(LABELS);
  });

  it('adds the two rate formulas, which reference columns by title', () => {
    const plan = planBoard([], { labels: LABELS });
    const f = plan.create.filter((c) => c.type === 'formula');
    expect(f.map((c) => c.title)).toEqual(['Bounce rate', 'Unsubscribe rate']);
    expect(f[0].formula).toMatch(/IF\(\{Sent\}>0,ROUND\(\{Bounced\}\/\{Sent\}\*100,1\),\"\"\)/);
    expect(f[1].formula).toMatch(/IF\(\{Sent\}>0,ROUND\(\{Unsubscribed\}\/\{Sent\}\*100,1\),\"\"\)/);
  });

  it('refuses an empty label list', () => {
    expect(() => planBoard([], { labels: [] })).toThrow(/labels/);
  });
});

describe('resultsBlock', () => {
  it('maps config keys to the column ids found by bare title', () => {
    const cols = COLUMN_SPECS.filter((c) => c.key).map((c, i) => ({ id: `c${i}`, title: `🔒 ${c.title}`, type: c.type }));
    const block = resultsBlock('123', cols);
    expect(block.boardId).toBe(123);
    expect(Object.keys(block.columns).sort()).toEqual(
      ['analytics', 'bounced', 'gave', 'giftTotal', 'month', 'registered', 'renewed', 'sent', 'spam', 'stage', 'unsubscribed', 'updated']);
    expect(block.columns.sent).toBe(cols.find((c) => c.title.endsWith('Sent')).id);
  });
  it('leaves a missing column as an empty string, for the operator to see', () => {
    expect(resultsBlock('1', []).columns.sent).toBe('');
  });
});

describe('boardDescription', () => {
  it('states the window and the over-count warning', () => {
    const d = boardDescription(30);
    expect(d).toMatch(/30 days/);
    expect(d).toMatch(/more than one email, so don't add a column up across emails/);
  });
});
