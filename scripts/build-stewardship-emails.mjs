// Writes the six stewardship emails as HTML previews, with sample values, to
// docs/email-branding/stewardship/. The copy and layout live in
// mailchimp-sync/src/stewardship/emails.ts, which the mailchimp-sync Worker renders per donor when
// it sends (docs/runbooks/stewardship-emails.md). Edit it there, then run
// `node scripts/build-stewardship-emails.mjs` to refresh these files; a test fails when they drift.
// The module loads through Node's type stripping, so it must stay strip-only TypeScript.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderStewardshipEmail, STEWARDSHIP_STAGES } from '../mailchimp-sync/src/stewardship/emails.ts';

export const OUTPUT_DIR = new URL('../docs/email-branding/stewardship/', import.meta.url);

export { STEWARDSHIP_STAGES };

export const SAMPLE_VALUES = {
  firstName: 'Jordan',
  lastGiftAmount: '$50.00',
  memberUntil: 'Jan 15, 2027',
  unsubscribeUrl: 'https://email.bikesiliconvalley.org/stewardship/unsubscribe?t=sample',
};

// The lapsed email goes after Member Until, so its sample date is in the past ("ended on").
const STAGE_SAMPLES = { lapsed: { memberUntil: 'Nov 20, 2026' } };

export const renderPreview = (stage) => `${renderStewardshipEmail(stage.key, { ...SAMPLE_VALUES, ...STAGE_SAMPLES[stage.key] }).html}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  for (const stage of STEWARDSHIP_STAGES) writeFileSync(new URL(`${stage.slug}.html`, OUTPUT_DIR), renderPreview(stage));
  console.log(`Wrote ${STEWARDSHIP_STAGES.length} emails to ${fileURLToPath(OUTPUT_DIR)}`);
}
