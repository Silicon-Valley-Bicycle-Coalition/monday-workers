// Writes the six stewardship emails as HTML previews, with sample values, to
// docs/email-branding/stewardship/. The copy is Markdown in mailchimp-sync/src/stewardship/copy/
// (format: its README.md) and the layout is mailchimp-sync/src/stewardship/emails.ts, which the
// mailchimp-sync Worker renders per donor when it sends (docs/runbooks/stewardship-emails.md). Edit
// them there, then run `node scripts/build-stewardship-emails.mjs` to refresh these files; a test
// fails when they drift. The module loads through Node's type stripping, so it must stay strip-only
// TypeScript.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseStewardshipCopy, renderStewardshipEmail, STAGE_SAMPLE_VALUES, STEWARDSHIP_STAGES } from '../mailchimp-sync/src/stewardship/emails.ts';

const COPY_DIR = new URL('../mailchimp-sync/src/stewardship/copy/', import.meta.url);
const read = (name) => readFileSync(new URL(name, COPY_DIR), 'utf8');

export const STEWARDSHIP_COPY = parseStewardshipCopy({
  stages: Object.fromEntries(STEWARDSHIP_STAGES.map((s) => [s.slug, read(`${s.slug}.md`)])),
  signature: read('signature.md'),
});

export const OUTPUT_DIR = new URL('../docs/email-branding/stewardship/', import.meta.url);

// Each email's copy as parsed: key, slug, sequence, campaign, subject and the rest.
export { STEWARDSHIP_COPY as STEWARDSHIP_STAGES };

export const SAMPLE_VALUES = {
  firstName: 'Jordan',
  lastGiftAmount: '$50.00',
  memberUntil: 'Jan 15, 2027',
  unsubscribeUrl: 'https://email.bikesiliconvalley.org/stewardship/unsubscribe?t=sample',
};

export const renderPreview = (stage) => `${renderStewardshipEmail(STEWARDSHIP_COPY, stage.key, { ...SAMPLE_VALUES, ...STAGE_SAMPLE_VALUES[stage.key] }).html}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  for (const stage of STEWARDSHIP_COPY) writeFileSync(new URL(`${stage.slug}.html`, OUTPUT_DIR), renderPreview(stage));
  console.log(`Wrote ${STEWARDSHIP_COPY.length} emails to ${fileURLToPath(OUTPUT_DIR)}`);
}
