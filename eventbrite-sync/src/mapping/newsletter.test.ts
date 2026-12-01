import { describe, it, expect } from 'vitest';
import { newsletterOptInFrom } from './newsletter';
import type { EventbriteAttendee } from '../eventbrite/client';

const OPT_IN = { enabled: true, questions: ['Send me SVBC news by email'], yesAnswers: ['Yes'] };

function attendee(answer: unknown, question = 'Send me SVBC news by email'): EventbriteAttendee {
  return { id: 'a1', event_id: '9001', answers: [{ question_id: '40', question, type: 'checkbox', answer }] } as EventbriteAttendee;
}

describe('newsletterOptInFrom', () => {
  it('is true when a configured question has a configured yes answer', () => {
    expect(newsletterOptInFrom(attendee('Yes'), OPT_IN)).toBe(true);
  });

  it('ignores case and surrounding space in the question and the answer', () => {
    expect(newsletterOptInFrom(attendee('  yes ', ' send me SVBC News by email  '), OPT_IN)).toBe(true);
  });

  it('reads a multiple-choice answer that lists the yes option among others', () => {
    expect(newsletterOptInFrom(attendee('Text me | Yes'), OPT_IN)).toBe(true);
  });

  it('is false for any other answer, a blank one or none', () => {
    expect(newsletterOptInFrom(attendee('No'), OPT_IN)).toBe(false);
    expect(newsletterOptInFrom(attendee('Yes please'), OPT_IN)).toBe(false);
    expect(newsletterOptInFrom(attendee(''), OPT_IN)).toBe(false);
    expect(newsletterOptInFrom(attendee(null), OPT_IN)).toBe(false);
    expect(newsletterOptInFrom({ id: 'a1', event_id: '9001' } as EventbriteAttendee, OPT_IN)).toBe(false);
  });

  it('never reads a question that is not configured, whatever it is answered', () => {
    expect(newsletterOptInFrom(attendee('Yes', 'Do you need a loaner bike?'), OPT_IN)).toBe(false);
    expect(newsletterOptInFrom(attendee('Yes', 'Send me SVBC news by email and text'), OPT_IN)).toBe(false);
  });
});
