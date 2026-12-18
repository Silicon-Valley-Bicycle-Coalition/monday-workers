// The stewardship emails' copy, loaded from ./copy/*.md (Text modules: wrangler.config.ts `rules`) and
// checked once when the Worker starts: a malformed file fails the tests and the deploy, never a send.
import { parseStewardshipCopy, renderStewardshipEmail as render, type EmailValues, type RenderedEmail, type StageKey, type StewardshipCopy } from './emails';
import welcomeDayAfter from './copy/welcome-day-after.md';
import welcome3Weeks from './copy/welcome-3-weeks.md';
import renewal3Weeks from './copy/renewal-3-weeks.md';
import renewal1Week from './copy/renewal-1-week.md';
import renewalDayOf from './copy/renewal-day-of.md';
import lapsed from './copy/lapsed.md';
import signature from './copy/signature.md';

export const STEWARDSHIP_COPY: readonly StewardshipCopy[] = parseStewardshipCopy({
  stages: {
    'welcome-day-after': welcomeDayAfter,
    'welcome-3-weeks': welcome3Weeks,
    'renewal-3-weeks': renewal3Weeks,
    'renewal-1-week': renewal1Week,
    'renewal-day-of': renewalDayOf,
    lapsed,
  },
  signature,
});

export function stewardshipCopy(stage: StageKey): StewardshipCopy {
  const copy = STEWARDSHIP_COPY.find((c) => c.key === stage);
  if (copy === undefined) throw new Error(`stewardship: unknown stage ${stage}`);
  return copy;
}

export function renderStewardshipEmail(stage: StageKey, values: EmailValues): RenderedEmail {
  return render(STEWARDSHIP_COPY, stage, values);
}
