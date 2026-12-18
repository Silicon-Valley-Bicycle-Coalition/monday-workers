import { describe, it, expect } from 'vitest';
import { redactPhones, toUsE164 } from './phone';

describe('toUsE164', () => {
  it.each([
    ['+14085550101', '+14085550101'],
    ['+1 408 555 0101', '+14085550101'],
    ['(408) 555-0101', '+14085550101'],
    ['408.555.0101', '+14085550101'],
    ['14085550101', '+14085550101'],
  ])('reads %s', (raw, expected) => {
    expect(toUsE164(raw)).toBe(expected);
  });

  it.each([null, undefined, '', '   ', '555-0101', '+44 20 7946 0958', '0085550101', '4081550101', '+1408555010199'])(
    'refuses %s',
    (raw) => {
      expect(toUsE164(raw)).toBeNull();
    },
  );
});

describe('redactPhones', () => {
  it('replaces a number in an error message', () => {
    expect(redactPhones('provider refused +1 (408) 555-0101: blocked')).toBe('provider refused [number]: blocked');
  });

  it('leaves short numbers alone', () => {
    expect(redactPhones('HTTP 429 after 3 tries')).toBe('HTTP 429 after 3 tries');
  });
});
