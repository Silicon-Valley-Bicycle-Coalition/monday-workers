// Builds a staff member's Gmail signatures from a JSON file of their details: a full one for new
// emails (logo, contact lines, optional campaign banner) and a text-only one for replies and
// forwards, so long threads don't repeat the banner. Images load from images.bikesiliconvalley.org,
// not from a pasted Google Doc, so they don't break when someone's copy of a Doc goes away.
//
//   node scripts/build-email-signature.mjs <details.json> [--out <dir>]
//
// Writes full.html, reply.html and preview.html to --out (default: beside the details file). Open
// preview.html in a browser, copy each box and paste it into Gmail › Settings › Signature.
// Runbook: docs/runbooks/email-signature.md. Example details:
// docs/email-branding/signature/example.json. Keep a real person's details file out of the repo:
// it is public.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ORG_NAME = 'Silicon Valley Bicycle Coalition';
export const ORG_URL = 'https://bikesiliconvalley.org';
export const INSTAGRAM_URL = 'https://www.instagram.com/bikesiliconvalley';
export const LOGO_URL = 'https://images.bikesiliconvalley.org/email/signature-logo-28ad5fb8d8d72247.png';
export const GMAIL_SIGNATURE_LIMIT = 10_000;

const INK = '#303030'; // svbc-ink
const MUTED = '#7a7d82'; // svbc-grey-text
const FONT = "Avenir, 'Avenir Next', 'Nunito Sans', Helvetica, Arial, sans-serif";
const TEXT = `font-family:${FONT};font-size:13px;line-height:18px;color:${INK};`;
const LINK = `color:${INK};text-decoration:underline;`;

export const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const isHttps = (url) => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

// Returns a list of problems with a details object; empty when it can be built.
export function validateDetails(d) {
  const problems = [];
  for (const key of ['name', 'title', 'email', 'phone']) {
    if (typeof d?.[key] !== 'string' || !d[key].trim()) problems.push(`"${key}" is required`);
  }
  if (typeof d?.email === 'string' && !/^[^@\s]+@[^@\s]+$/.test(d.email)) problems.push('"email" is not an email address');
  if (typeof d?.phone === 'string' && d.phone.replace(/\D/g, '').length !== 10) problems.push('"phone" needs 10 digits (a US number)');
  if (d?.ext !== undefined && !/^\d{1,6}$/.test(String(d.ext))) problems.push('"ext" must be digits');
  if (d?.meetingUrl !== undefined && !isHttps(d.meetingUrl)) problems.push('"meetingUrl" must be an https URL');
  const c = d?.campaign;
  if (c !== undefined) {
    for (const key of ['url', 'bannerUrl', 'bannerAlt', 'cta']) {
      if (typeof c[key] !== 'string' || !c[key].trim()) problems.push(`"campaign.${key}" is required`);
    }
    for (const key of ['url', 'bannerUrl']) {
      if (typeof c[key] === 'string' && !isHttps(c[key])) problems.push(`"campaign.${key}" must be an https URL`);
    }
    for (const key of ['bannerWidth', 'bannerHeight']) {
      if (!Number.isInteger(c[key]) || c[key] < 50 || c[key] > 600) problems.push(`"campaign.${key}" must be a whole number of pixels, 50 to 600`);
    }
  }
  return problems;
}

const a = (href, label) => `<a href="${escapeHtml(href)}" style="${LINK}">${escapeHtml(label)}</a>`;
const sep = `<span style="color:${MUTED};">|</span>`;

// Renders { full, reply } HTML fragments for Gmail's signature editor. Throws on invalid details.
export function renderSignatures(d) {
  const problems = validateDetails(d);
  if (problems.length) throw new Error(`Signature details: ${problems.join('; ')}`);

  const digits = d.phone.replace(/\D/g, '');
  const telHref = `tel:+1${digits}${d.ext ? `,${d.ext}` : ''}`;
  const phone = `${escapeHtml(d.phone)}${d.ext ? ` ext.&nbsp;${escapeHtml(d.ext)}` : ''}`;
  const phoneLink = `<a href="${telHref}" style="${LINK}">${phone}</a>`;
  const links = [a(ORG_URL, 'bikesiliconvalley.org'), a(INSTAGRAM_URL, 'Instagram @bikesiliconvalley')];
  if (d.meetingUrl) links.push(a(d.meetingUrl, 'Schedule a meeting'));

  const c = d.campaign;
  const banner = c
    ? `<tr><td colspan="2" style="padding:10px 0 0 0;${TEXT}"><a href="${escapeHtml(c.url)}"><img src="${escapeHtml(c.bannerUrl)}" width="${c.bannerWidth}" height="${c.bannerHeight}" alt="${escapeHtml(c.bannerAlt)}" style="display:block;border:0;width:${c.bannerWidth}px;height:${c.bannerHeight}px;"></a><div style="padding-top:6px;">${a(c.url, c.cta)}</div></td></tr>`
    : '';

  const full = `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="border-collapse:collapse;"><tr>`
    + `<td valign="top" style="padding:0 14px 0 0;"><a href="${ORG_URL}"><img src="${LOGO_URL}" width="158" height="69" alt="${ORG_NAME}" style="display:block;border:0;width:158px;height:69px;"></a></td>`
    + `<td valign="top" style="${TEXT}"><b>${escapeHtml(d.name)}</b>${d.pronouns ? ` ${sep} ${escapeHtml(d.pronouns)}` : ''}<br>`
    + `<b>${escapeHtml(d.title)}</b><br>${ORG_NAME}<br>`
    + `<a href="mailto:${escapeHtml(d.email)}" style="${LINK}">${escapeHtml(d.email)}</a><br>`
    + `${phoneLink}<br>${links.join(` ${sep} `)}</td></tr>${banner}</table>`;

  const reply = `<div style="${TEXT}"><b>${escapeHtml(d.name)}</b>${d.pronouns ? ` (${escapeHtml(d.pronouns)})` : ''} · ${escapeHtml(d.title)} · ${ORG_NAME}<br>`
    + `${phoneLink} · ${a(ORG_URL, 'bikesiliconvalley.org')}</div>`;

  for (const [which, html] of [['full', full], ['reply', reply]]) {
    if (html.length > GMAIL_SIGNATURE_LIMIT) throw new Error(`The ${which} signature is ${html.length} characters; Gmail allows ${GMAIL_SIGNATURE_LIMIT}`);
  }
  return { full, reply };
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

export function writeSignatures(details, outDir) {
  const signatures = renderSignatures(details);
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
  if (args.length !== 1 || (outIndex >= 0 && !outArg)) {
    console.error('Usage: node scripts/build-email-signature.mjs <details.json> [--out <dir>]');
    process.exit(2);
  }
  const detailsPath = resolve(args[0]);
  const outDir = resolve(outArg ?? dirname(detailsPath));
  try {
    const { full, reply } = writeSignatures(JSON.parse(readFileSync(detailsPath, 'utf8')), outDir);
    console.log(`Wrote full.html (${full.length} chars), reply.html (${reply.length} chars) and preview.html to ${outDir}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
