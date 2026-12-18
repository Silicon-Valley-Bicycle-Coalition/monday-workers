import { describe, it, expect } from 'vitest';
import { SEGMENT_LIMIT, unclaimedText } from './message';

describe('unclaimedText', () => {
  it('names the tag and the event, and offers STOP', () => {
    const text = unclaimedText({ tag: '101', eventName: 'Sunday Streets' });
    expect(text).toBe(
      'SVBC Bike Valet: your bike (tag 101) is still at the valet for Sunday Streets. We are closing now. Please come to the corral or reply. Reply STOP to opt out.',
    );
    expect(text.length).toBeLessThanOrEqual(SEGMENT_LIMIT);
  });

  it('cuts a long event name to keep one segment', () => {
    const text = unclaimedText({ tag: '1234', eventName: 'The Very Long Annual Downtown Santa Clara Art and Wine Festival' });
    expect(text.length).toBeLessThanOrEqual(SEGMENT_LIMIT);
    expect(text).toContain('tag 1234');
    expect(text).toContain('Reply STOP');
  });

  it('drops the event name when it cannot fit at all', () => {
    const text = unclaimedText({ tag: '1', eventName: 'x'.repeat(400) });
    expect(text.length).toBeLessThanOrEqual(SEGMENT_LIMIT);
  });

  it('keeps to plain ASCII so the text stays GSM-7', () => {
    const text = unclaimedText({ tag: '7', eventName: 'Café “Night” 🚲' });
    expect(text).toMatch(/^[\x20-\x7E]+$/);
  });

  it('never lets a tag carry extra text', () => {
    const text = unclaimedText({ tag: '12 call 555 now please ok', eventName: 'Fair' });
    expect(text).toContain('(tag 12call555now)');
    expect(text).not.toContain('please');
  });
});
