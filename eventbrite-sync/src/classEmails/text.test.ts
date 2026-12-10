import { describe, expect, it } from 'vitest';
import { fillPlaceholders, kindLabel } from './text';

describe('fillPlaceholders', () => {
  it('fills a known name, with or without spaces inside the braces', () => {
    expect(fillPlaceholders('Hi {{First Name}} and {{  First Name }}', { 'First Name': 'Sam' })).toBe('Hi Sam and Sam');
  });

  it('leaves an unknown, null or empty placeholder as typed', () => {
    expect(fillPlaceholders('{{ Nope }} {{Gone}} {{ }} {{}}', { Gone: null })).toBe('{{ Nope }} {{Gone}} {{ }} {{}}');
  });

  it('rejects a long unclosed placeholder quickly', () => {
    const text = '{{' + ' '.repeat(50_000);
    const started = Date.now();
    expect(fillPlaceholders(text, {})).toBe(text);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('kindLabel', () => {
  it('numbers an event update and leaves other kinds as they are', () => {
    expect(kindLabel('update', 2)).toBe('Event update 2');
    expect(kindLabel('reminder', 0)).toBe('Reminder');
  });
});
