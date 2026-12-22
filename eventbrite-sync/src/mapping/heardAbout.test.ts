import { afterEach, describe, expect, it, vi } from 'vitest';
import { heardAboutFromAnswers } from './heardAbout';
import type { EventbriteAttendee } from '../eventbrite/client';
import production from '../../config/svbc.json';

const HEARD_ABOUT = production.attendeeSync.heardAbout;
const QUESTION = 'How did you find out about this class?';

const attendee = (answer: unknown, question = QUESTION, type = 'multiple_choice'): EventbriteAttendee =>
  ({ id: 'a1', event_id: '9001', answers: [{ question_id: '50', question, type, answer }] }) as EventbriteAttendee;

afterEach(() => vi.restoreAllMocks());

describe('heardAboutFromAnswers', () => {
  // The Post-Class Survey's own labels (board 18424530692), which the order form copies.
  it.each([
    'Search engine (e.g. Google)', 'Eventbrite', 'Meta ad', 'Word of mouth (family or friend)', 'SVBC website', 'SVBC e-newsletter',
    'SVBC social media', 'VTA website', 'VTA social media', 'Commute.org website', 'Commute.org social media', 'Other',
  ])('reads "%s" as itself', (choice) => {
    expect(heardAboutFromAnswers(attendee(choice), HEARD_ABOUT)).toEqual([choice]);
  });

  it('reads several ticked choices, each once, in config order', () => {
    expect(heardAboutFromAnswers(attendee('VTA website | Eventbrite | VTA website'), HEARD_ABOUT)).toEqual(['Eventbrite', 'VTA website']);
  });

  it('ignores case, spacing and punctuation in the question and the choices', () => {
    expect(heardAboutFromAnswers(attendee(' svbc E-Newsletter ', ' How did you find out about this class '), HEARD_ABOUT)).toEqual(['SVBC e-newsletter']);
  });

  it("reads the Spanish survey's wording under the English label", () => {
    expect(heardAboutFromAnswers(attendee('Familia o amigo | Sitio de VTA', '¿Cómo te enteraste sobre esta clase?'), HEARD_ABOUT))
      .toEqual(['Word of mouth (family or friend)', 'VTA website']);
  });

  it('writes a choice staff added to the form as it stands, after the listed ones', () => {
    expect(heardAboutFromAnswers(attendee(' Bike  shop flyer | VTA website | bike shop flyer'), HEARD_ABOUT)).toEqual(['VTA website', 'bike shop flyer']);
  });

  it('leaves out typed text, and warns without it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(heardAboutFromAnswers(attendee('free-text-fixture | Eventbrite', QUESTION, 'text'), HEARD_ABOUT)).toEqual(['Eventbrite']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('free-text-fixture');
  });

  it('is empty for another question, a blank answer or no answers', () => {
    expect(heardAboutFromAnswers(attendee('Eventbrite', 'Which site do you use most?'), HEARD_ABOUT)).toEqual([]);
    expect(heardAboutFromAnswers(attendee(''), HEARD_ABOUT)).toEqual([]);
    expect(heardAboutFromAnswers(attendee(null), HEARD_ABOUT)).toEqual([]);
    expect(heardAboutFromAnswers({ id: 'a1' }, HEARD_ABOUT)).toEqual([]);
  });
});
