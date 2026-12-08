// The one renderer for SVBC staff Gmail signatures: a full one for new emails (logo, contact lines,
// the current campaign's banner) and a text-only one for replies and forwards. The page here loads
// it in the browser and scripts/build-email-signature.mjs imports it in Node, so it must stay a
// plain ES module with no `node:` imports. The organisation lines, logo and campaign come from a
// template object (email-signature/config/template.default.json is the starting one), never from a
// person's details. Runbook: docs/runbooks/email-signature.md.

export const GMAIL_SIGNATURE_LIMIT = 10_000;

/** Longest accepted length of each free-text detail; the form's `maxlength` and validateDetails use these. */
export const LIMITS = { name: 60, pronouns: 20, title: 100, email: 100, meetingUrl: 300 };

/** The longest details the form accepts, to check that a template still fits Gmail at the worst case. */
export const LONGEST_DETAILS = {
  name: 'x'.repeat(LIMITS.name),
  pronouns: 'x'.repeat(LIMITS.pronouns),
  title: 'x'.repeat(LIMITS.title),
  email: `${'x'.repeat(LIMITS.email - '@example.org'.length)}@example.org`,
  phone: '408-287-7259',
  ext: '999999',
  meetingUrl: `https://${'x'.repeat(LIMITS.meetingUrl - 'https://'.length)}`,
};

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

/**
 * Problems with one person's details; empty when they can be built.
 * @returns {Array<{ field: string, message: string }>}
 */
export function validateDetails(d) {
  const problems = [];
  const add = (field, message) => problems.push({ field, message });
  for (const key of ['name', 'title', 'email', 'phone']) {
    if (typeof d?.[key] !== 'string' || !d[key].trim()) add(key, `"${key}" is required`);
  }
  for (const [key, max] of Object.entries(LIMITS)) {
    if (typeof d?.[key] === 'string' && d[key].length > max) add(key, `"${key}" must be at most ${max} characters`);
  }
  if (typeof d?.email === 'string' && !/^[^@\s]+@[^@\s]+$/.test(d.email)) add('email', '"email" is not an email address');
  if (typeof d?.phone === 'string' && d.phone.replace(/\D/g, '').length !== 10) add('phone', '"phone" needs 10 digits (a US number)');
  if (d?.ext !== undefined && !/^\d{1,6}$/.test(String(d.ext))) add('ext', '"ext" must be digits');
  if (d?.meetingUrl !== undefined && !isHttps(d.meetingUrl)) add('meetingUrl', '"meetingUrl" must be an https URL');
  if (d?.campaign !== undefined) {
    add('campaign', '"campaign" comes from the published template (or --template <file> for the CLI); remove it from the details file');
  }
  return problems;
}

const text = (v) => typeof v === 'string' && v.trim() !== '';
const isDate = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  // An impossible month or day is an invalid Date (toISOString would throw); a real-looking one
  // like 02-30 rolls over, so it must round-trip.
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

/**
 * Problems with a template, as `"template.<path>" ...` messages; empty when it can be rendered.
 * The campaign may be absent or null (no banner); when present it is checked whole.
 * @returns {string[]}
 */
export function validateTemplate(t) {
  const problems = [];
  const need = (obj, path, keys) => {
    for (const key of keys) if (!text(obj?.[key])) problems.push(`"template.${path}${key}" is required`);
  };
  const https = (obj, path, keys) => {
    for (const key of keys) if (text(obj?.[key]) && !isHttps(obj[key])) problems.push(`"template.${path}${key}" must be an https URL`);
  };
  const pixels = (obj, path, keys, min, max) => {
    for (const key of keys) {
      if (!Number.isInteger(obj?.[key]) || obj[key] < min || obj[key] > max) problems.push(`"template.${path}${key}" must be a whole number of pixels, ${min} to ${max}`);
    }
  };
  if (!t || typeof t !== 'object') return ['"template" is required'];

  need(t, '', ['orgName']);
  need(t.website, 'website.', ['label', 'url']);
  https(t.website, 'website.', ['url']);

  if (!Array.isArray(t.socials)) problems.push('"template.socials" must be a list');
  else {
    if (t.socials.length > 3) problems.push('"template.socials" allows at most 3 links');
    t.socials.forEach((social, i) => {
      need(social, `socials[${i}].`, ['label', 'url']);
      https(social, `socials[${i}].`, ['url']);
    });
  }

  need(t.logo, 'logo.', ['url', 'alt']);
  https(t.logo, 'logo.', ['url']);
  pixels(t.logo, 'logo.', ['width', 'height'], 20, 400);

  const c = t.campaign;
  if (c !== undefined && c !== null) {
    if (typeof c.enabled !== 'boolean') problems.push('"template.campaign.enabled" must be true or false');
    need(c, 'campaign.', ['url', 'bannerUrl', 'bannerAlt', 'cta']);
    https(c, 'campaign.', ['url', 'bannerUrl']);
    pixels(c, 'campaign.', ['bannerWidth', 'bannerHeight'], 50, 600);
    if (c.endsOn !== null && !isDate(c.endsOn)) problems.push('"template.campaign.endsOn" must be a date like 2026-12-31, or null');
  }
  return problems;
}

/** Today's date in Pacific time as YYYY-MM-DD, the day a campaign's `endsOn` is judged against. */
export function pacificDate(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Whether the banner shows on `today` (YYYY-MM-DD): the campaign exists, is enabled, and hasn't ended. */
export function campaignActive(template, today) {
  const c = template?.campaign;
  if (!c || c.enabled !== true) return false;
  return c.endsOn === null || c.endsOn === undefined || today <= c.endsOn;
}

const a = (href, label) => `<a href="${escapeHtml(href)}" style="${LINK}">${escapeHtml(label)}</a>`;
const sep = `<span style="color:${MUTED};">|</span>`;

// Both signatures for validated inputs, with no size check.
function build(d, template, today) {
  const problems = [...validateDetails(d).map((p) => p.message), ...validateTemplate(template)];
  if (problems.length) throw new Error(`Signature details: ${problems.join('; ')}`);

  const { orgName, website, socials, logo } = template;
  const org = escapeHtml(orgName);
  const digits = d.phone.replace(/\D/g, '');
  const telHref = `tel:+1${digits}${d.ext ? `,${d.ext}` : ''}`;
  const phone = `${escapeHtml(d.phone)}${d.ext ? ` ext.&nbsp;${escapeHtml(d.ext)}` : ''}`;
  const phoneLink = `<a href="${telHref}" style="${LINK}">${phone}</a>`;
  const links = [a(website.url, website.label), ...socials.map((s) => a(s.url, s.label))];
  if (d.meetingUrl) links.push(a(d.meetingUrl, 'Schedule a meeting'));

  const c = template.campaign;
  const banner = campaignActive(template, today)
    ? `<tr><td colspan="2" style="padding:10px 0 0 0;${TEXT}"><a href="${escapeHtml(c.url)}"><img src="${escapeHtml(c.bannerUrl)}" width="${c.bannerWidth}" height="${c.bannerHeight}" alt="${escapeHtml(c.bannerAlt)}" style="display:block;border:0;width:${c.bannerWidth}px;height:${c.bannerHeight}px;"></a><div style="padding-top:6px;">${a(c.url, c.cta)}</div></td></tr>`
    : '';

  const full = `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="border-collapse:collapse;"><tr>`
    + `<td valign="top" style="padding:0 14px 0 0;"><a href="${escapeHtml(website.url)}"><img src="${escapeHtml(logo.url)}" width="${logo.width}" height="${logo.height}" alt="${escapeHtml(logo.alt)}" style="display:block;border:0;width:${logo.width}px;height:${logo.height}px;"></a></td>`
    + `<td valign="top" style="${TEXT}"><b>${escapeHtml(d.name)}</b>${d.pronouns ? ` ${sep} ${escapeHtml(d.pronouns)}` : ''}<br>`
    + `<b>${escapeHtml(d.title)}</b><br>${org}<br>`
    + `<a href="mailto:${escapeHtml(d.email)}" style="${LINK}">${escapeHtml(d.email)}</a><br>`
    + `${phoneLink}<br>${links.join(` ${sep} `)}</td></tr>${banner}</table>`;

  const reply = `<div style="${TEXT}"><b>${escapeHtml(d.name)}</b>${d.pronouns ? ` (${escapeHtml(d.pronouns)})` : ''} · ${escapeHtml(d.title)} · ${org}<br>`
    + `${phoneLink} · ${a(website.url, website.label)}</div>`;
  return { full, reply };
}

const tooLong = ({ full, reply }) => [['full', full], ['reply', reply]]
  .filter(([, html]) => html.length > GMAIL_SIGNATURE_LIMIT)
  .map(([which, html]) => `The ${which} signature is ${html.length} characters; Gmail allows ${GMAIL_SIGNATURE_LIMIT}`);

/**
 * Renders { full, reply } HTML fragments for Gmail's signature editor. Throws on invalid details
 * or template, or when either signature is over Gmail's limit. The banner shows when the
 * template's campaign is active on `today` (YYYY-MM-DD, default today in Pacific time).
 */
export function renderSignatures(d, template, { today = pacificDate(new Date()) } = {}) {
  const signatures = build(d, template, today);
  const problems = tooLong(signatures);
  if (problems.length) throw new Error(problems.join('; '));
  return signatures;
}

/** The messages for any signature over Gmail's limit when `template` meets the longest details; empty when it fits. */
export function fitsGmail(template, today = pacificDate(new Date())) {
  return tooLong(build(LONGEST_DETAILS, template, today));
}
