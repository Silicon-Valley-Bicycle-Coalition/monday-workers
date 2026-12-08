// The one renderer for SVBC staff Gmail signatures: a full one for new emails (logo, contact lines,
// the current campaign's banner) and a text-only one for replies and forwards. The page here loads
// it in the browser and scripts/build-email-signature.mjs imports it in Node, so it must stay a
// plain ES module with no `node:` imports. The campaign comes from campaign.json beside it, never
// from a person's details. Runbook: docs/runbooks/email-signature.md.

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
  if (typeof d?.email === 'string' && !/^[^@\s]+@[^@\s]+$/.test(d.email)) add('email', '"email" is not an email address');
  if (typeof d?.phone === 'string' && d.phone.replace(/\D/g, '').length !== 10) add('phone', '"phone" needs 10 digits (a US number)');
  if (d?.ext !== undefined && !/^\d{1,6}$/.test(String(d.ext))) add('ext', '"ext" must be digits');
  if (d?.meetingUrl !== undefined && !isHttps(d.meetingUrl)) add('meetingUrl', '"meetingUrl" must be an https URL');
  if (d?.campaign !== undefined) {
    add('campaign', '"campaign" now comes from email-signature/public/campaign.json; remove it from the details file');
  }
  return problems;
}

/**
 * Problems with the campaign from campaign.json; `null` (no campaign running) has none.
 * @returns {string[]}
 */
export function validateCampaign(c) {
  if (c === null) return [];
  const problems = [];
  for (const key of ['url', 'bannerUrl', 'bannerAlt', 'cta']) {
    if (typeof c?.[key] !== 'string' || !c[key].trim()) problems.push(`"campaign.${key}" is required`);
  }
  for (const key of ['url', 'bannerUrl']) {
    if (typeof c?.[key] === 'string' && !isHttps(c[key])) problems.push(`"campaign.${key}" must be an https URL`);
  }
  for (const key of ['bannerWidth', 'bannerHeight']) {
    if (!Number.isInteger(c?.[key]) || c[key] < 50 || c[key] > 600) problems.push(`"campaign.${key}" must be a whole number of pixels, 50 to 600`);
  }
  return problems;
}

const a = (href, label) => `<a href="${escapeHtml(href)}" style="${LINK}">${escapeHtml(label)}</a>`;
const sep = `<span style="color:${MUTED};">|</span>`;

/**
 * Renders { full, reply } HTML fragments for Gmail's signature editor. Throws on invalid details
 * or campaign. `campaign` is campaign.json's `campaign`: an object, or null for no banner.
 */
export function renderSignatures(d, campaign) {
  const problems = [...validateDetails(d).map((p) => p.message), ...validateCampaign(campaign)];
  if (problems.length) throw new Error(`Signature details: ${problems.join('; ')}`);

  const digits = d.phone.replace(/\D/g, '');
  const telHref = `tel:+1${digits}${d.ext ? `,${d.ext}` : ''}`;
  const phone = `${escapeHtml(d.phone)}${d.ext ? ` ext.&nbsp;${escapeHtml(d.ext)}` : ''}`;
  const phoneLink = `<a href="${telHref}" style="${LINK}">${phone}</a>`;
  const links = [a(ORG_URL, 'bikesiliconvalley.org'), a(INSTAGRAM_URL, 'Instagram @bikesiliconvalley')];
  if (d.meetingUrl) links.push(a(d.meetingUrl, 'Schedule a meeting'));

  const c = campaign;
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
