// Builds a staff member's Gmail signatures from a JSON file of their details: a full one for new
// emails (logo, contact lines, the current campaign's banner) and a text-only one for replies and
// forwards, so long threads don't repeat the banner. Images load from images.bikesiliconvalley.org,
// not from a pasted Google Doc, so they don't break when someone's copy of a Doc goes away.
//
// Staff normally use the page at signature.bikesiliconvalley.org instead (email-signature/). Both
// render with email-signature/public/signature.mjs from a template (org lines, logo, campaign), so
// they produce the same HTML. The CLI's template is email-signature/config/template.default.json
// unless --template <file> names another, such as one copied from the admin page.
//
//   node scripts/build-email-signature.mjs <details.json> [--out <dir>] [--template <file>]
//
// Writes full.html, reply.html and preview.html to --out (default: beside the details file). Open
// preview.html in a browser, copy each box and paste it into Gmail › Settings › Signature.
// Runbook: docs/runbooks/email-signature.md. Example details:
// docs/email-branding/signature/example.json. Keep a real person's details file out of the repo:
// it is public.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderSignatures } from '../email-signature/public/signature.mjs';

export { campaignActive, escapeHtml, fitsGmail, GMAIL_SIGNATURE_LIMIT, LIMITS, LONGEST_DETAILS, pacificDate, renderSignatures, validateDetails, validateTemplate } from '../email-signature/public/signature.mjs';

export const DEFAULT_TEMPLATE_PATH = fileURLToPath(new URL('../email-signature/config/template.default.json', import.meta.url));

// The template to render with: the default, or a file such as one copied from the admin page.
export function readTemplate(path = DEFAULT_TEMPLATE_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// A page to open in a browser and copy each signature from; the dark panel checks the logo.
export function renderPreview({ full, reply }) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SVBC email signature</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;max-width:760px;color:#303030}h2{font-size:14px;margin:28px 0 8px}.pane{padding:16px;border:1px solid #ddd;border-radius:8px}.dark{background:#1f1f1f}p{font-size:13px}</style></head>
<body>
<p>Drag-select everything inside a box, copy it, and paste it into Gmail › Settings › Signature (Cmd+A would select the whole page). Use the first for new emails and the second for replies and forwards.</p>
<h2>New emails</h2><div class="pane">${full}</div>
<h2>Replies and forwards</h2><div class="pane">${reply}</div>
<h2>Dark background (logo check only; mail apps recolour the text themselves)</h2><div class="pane dark">${full}</div>
</body></html>
`;
}

export function writeSignatures(details, outDir, template = readTemplate(), options) {
  const signatures = renderSignatures(details, template, options);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'full.html'), `${signatures.full}\n`);
  writeFileSync(join(outDir, 'reply.html'), `${signatures.reply}\n`);
  writeFileSync(join(outDir, 'preview.html'), renderPreview(signatures));
  return signatures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf('--out');
  const outArg = outIndex >= 0 ? args.splice(outIndex, 2)[1] : undefined;
  const templateIndex = args.indexOf('--template');
  const templateArg = templateIndex >= 0 ? args.splice(templateIndex, 2)[1] : undefined;
  if (args.length !== 1 || (outIndex >= 0 && !outArg) || (templateIndex >= 0 && !templateArg)) {
    console.error('Usage: node scripts/build-email-signature.mjs <details.json> [--out <dir>] [--template <file>]');
    process.exit(2);
  }
  const detailsPath = resolve(args[0]);
  const outDir = resolve(outArg ?? dirname(detailsPath));
  try {
    const { full, reply } = writeSignatures(JSON.parse(readFileSync(detailsPath, 'utf8')), outDir, readTemplate(templateArg ? resolve(templateArg) : undefined));
    console.log(`Wrote full.html (${full.length} chars), reply.html (${reply.length} chars) and preview.html to ${outDir}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
