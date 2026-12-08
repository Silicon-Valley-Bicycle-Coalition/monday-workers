// The admin page's logic, kept out of the DOM so Node can test it (test/admin.test.mjs). No imports:
// the renderer is passed in, because in the browser it is /admin/signature.mjs and in Node it is
// public/signature.mjs. admin.mjs wires this to the page.

/** The made-up person the preview shows the draft with. */
export const SAMPLE_DETAILS = {
  name: 'Alex Rivera',
  pronouns: 'they/them',
  title: 'Program Coordinator',
  email: 'alex.rivera@example.org',
  phone: '408-287-7259',
  ext: '101',
  meetingUrl: 'https://calendar.example.org/alex-rivera',
};

export const SOCIAL_ROWS = 3;

const str = (v) => (typeof v === 'string' ? v : '');
const trim = (v) => str(v).trim();
const num = (v) => (Number.isInteger(v) ? v : undefined);

/**
 * The form's values for a template: flat strings for each input, `campaignEnabled` as a boolean,
 * `socials` padded to three rows, and the image sizes carried along (they aren't inputs).
 */
export function formFromTemplate(t) {
  const c = t?.campaign ?? null;
  const socials = Array.isArray(t?.socials) ? t.socials.slice(0, SOCIAL_ROWS).map((s) => ({ label: str(s?.label), url: str(s?.url) })) : [];
  while (socials.length < SOCIAL_ROWS) socials.push({ label: '', url: '' });
  return {
    campaignEnabled: c?.enabled === true,
    campaignUrl: str(c?.url),
    bannerUrl: str(c?.bannerUrl),
    bannerWidth: num(c?.bannerWidth),
    bannerHeight: num(c?.bannerHeight),
    bannerAlt: str(c?.bannerAlt),
    cta: str(c?.cta),
    endsOn: str(c?.endsOn),
    orgName: str(t?.orgName),
    websiteLabel: str(t?.website?.label),
    websiteUrl: str(t?.website?.url),
    socials,
    logoUrl: str(t?.logo?.url),
    logoWidth: num(t?.logo?.width),
    logoHeight: num(t?.logo?.height),
    logoAlt: str(t?.logo?.alt),
  };
}

// The display size of the picked image, or the size the form already had when the list lacks it
// (the list failed to load, or the template points somewhere else; the problems list says so).
function sizeOf(url, kind, images, width, height) {
  const row = (images ?? []).find((i) => i.url === url && i.kind === kind);
  return row ? { width: row.display.width, height: row.display.height } : { width, height };
}

/**
 * The template the form describes. Text is trimmed, a blank end date is null, empty social rows are
 * dropped, and the banner and logo sizes are the picked image's display size from `images`
 * (GET /api/admin/images rows). A switched-off campaign with nothing filled in is no campaign.
 */
export function templateFromForm(v, images) {
  const campaignText = [v.campaignUrl, v.bannerUrl, v.bannerAlt, v.cta, v.endsOn].map(trim);
  let campaign = null;
  if (v.campaignEnabled || campaignText.some(Boolean)) {
    const bannerUrl = trim(v.bannerUrl);
    const banner = sizeOf(bannerUrl, 'banner', images, v.bannerWidth, v.bannerHeight);
    campaign = {
      enabled: v.campaignEnabled === true,
      url: trim(v.campaignUrl),
      bannerUrl,
      bannerWidth: banner.width,
      bannerHeight: banner.height,
      bannerAlt: trim(v.bannerAlt),
      cta: trim(v.cta),
      endsOn: trim(v.endsOn) || null,
    };
  }
  const logoUrl = trim(v.logoUrl);
  const logo = sizeOf(logoUrl, 'logo', images, v.logoWidth, v.logoHeight);
  return {
    orgName: trim(v.orgName),
    website: { label: trim(v.websiteLabel), url: trim(v.websiteUrl) },
    socials: (v.socials ?? []).map((s) => ({ label: trim(s?.label), url: trim(s?.url) })).filter((s) => s.label || s.url),
    logo: { url: logoUrl, width: logo.width, height: logo.height, alt: trim(v.logoAlt) },
    campaign,
  };
}

// "Dec 9, 2026, 1:05 PM", Pacific time.
const pacific = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const pacificTime = (iso) => pacific.format(new Date(iso));

/** The history table's rows, from GET /api/admin/state's `history`. */
export function historyRows(history) {
  return (history ?? []).map((h) => ({
    version: h.version,
    when: pacificTime(h.publishedAt),
    by: h.publishedBy,
    note: h.restoredFrom ? `Restored from version ${h.restoredFrom}` : '',
  }));
}

/**
 * Everything that would stop the template being published, in the order the server checks them:
 * the template itself, then the image allow-list, then Gmail's limit at the longest details.
 * `renderer` is signature.mjs ({ validateTemplate, fitsGmail }).
 */
export function draftProblems(template, images, today, renderer) {
  const problems = renderer.validateTemplate(template);
  if (problems.length) return problems;
  const imageProblems = [];
  const check = (url, kind, path, owner, w, h) => {
    const row = (images ?? []).find((i) => i.url === url);
    if (!row || row.kind !== kind) imageProblems.push(`"template.${path}" must be an uploaded image`);
    else if (w !== row.display.width || h !== row.display.height) {
      imageProblems.push(`"template.${owner}" size must be ${row.display.width} × ${row.display.height}, the image's display size`);
    }
  };
  check(template.logo.url, 'logo', 'logo.url', 'logo', template.logo.width, template.logo.height);
  const c = template.campaign;
  if (c) check(c.bannerUrl, 'banner', 'campaign.bannerUrl', 'campaign', c.bannerWidth, c.bannerHeight);
  if (imageProblems.length) return imageProblems;
  return renderer.fitsGmail(template, today);
}

const LABELS = {
  template: 'The template',
  orgName: 'Organization name',
  'website.label': 'Website label',
  'website.url': 'Website link',
  socials: 'Social links',
  logo: 'Logo',
  'logo.url': 'Logo image',
  'logo.alt': 'Logo alt text',
  'logo.width': 'Logo width',
  'logo.height': 'Logo height',
  campaign: 'Banner',
  'campaign.enabled': 'Show the campaign',
  'campaign.url': 'Campaign link',
  'campaign.bannerUrl': 'Banner image',
  'campaign.bannerAlt': 'Banner alt text',
  'campaign.bannerWidth': 'Banner width',
  'campaign.bannerHeight': 'Banner height',
  'campaign.cta': 'Call to action',
  'campaign.endsOn': 'End date',
};

/** A renderer or server message with its `"template.<path>"` named as the form labels it. */
export function problemText(message) {
  return String(message).replace(/"template(?:\.([^"]+))?"/g, (whole, path = '') => {
    if (!path) return LABELS.template;
    const social = /^socials\[(\d+)\]\.(label|url)$/.exec(path);
    if (social) return `Social link ${Number(social[1]) + 1} ${social[2] === 'url' ? 'URL' : 'label'}`;
    return LABELS[path] ?? whole;
  });
}

/** The Download JSON file name for a version. */
export const templateFileName = (version) => `signature-template-v${version}.json`;
