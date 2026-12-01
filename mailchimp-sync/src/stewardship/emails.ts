// The five stewardship emails (docs/runbooks/stewardship-emails.md), the single source of their
// copy. The daily run renders them per donor; scripts/build-stewardship-emails.mjs renders them
// with sample values into docs/email-branding/stewardship/ as previews. They follow
// docs/design-system (EmailLayout).
//
// No imports and strip-only TypeScript (no enums, namespaces or parameter properties): the script
// loads this file through Node's type stripping, which can't resolve extensionless imports.
// A whole HTML document, as member-portal's email layout: lang, viewport and a <style> for dark mode
// and narrow screens (clients that drop <style> still get the inline light styles).

export type StageKey = 'welcomeDayAfter' | 'welcome3Weeks' | 'renewal3Weeks' | 'renewal1Week' | 'renewalDayOf' | 'lapsed';

// Already formatted for display (see format.ts): lastGiftAmount like "$50.00" and memberUntil like
// "Aug 12, 2026" go in as given. Every value is escaped here.
export interface EmailValues {
  firstName: string;
  lastGiftAmount: string;
  memberUntil: string;
  unsubscribeUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

interface Stage {
  key: StageKey;
  slug: string;
  // The monday Sequence this email replaced, and the name the runbook still uses.
  sequence: string;
  subject: string;
  campaign: string;
  photo: string;
  alt: string;
  band: string[];
  // The inbox preview line shown after the subject; hidden in the email itself.
  // May merge a value (the lapsed email names Member Until).
  preheader: string | ((v: EmailValues) => string);
  body: (v: EmailValues) => string[];
  postscript?: string[];
}

// Copied from dtd-sync/src/email/escapeHtml.ts: trivial enough to duplicate rather than import.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SITE = 'https://bikesiliconvalley.org';
const SUPPORT = `${SITE}/join-and-support`;
const VOLUNTEER = `${SUPPORT}/volunteer-with-svbc`;
// Hosted by member-portal, and the R2 bucket svbc-email-images.
const LOGO = 'https://member.bikesiliconvalley.org/email/logo.png';
const PHOTOS = 'https://images.bikesiliconvalley.org/email';
// The footer's social links, as on bikesiliconvalley.org's footer. PNG icons (few email clients
// render SVG), white on black circles, 96 px shown at 32. Facebook to TikTok are the website's own
// icons; the site shows a plain link icon for Eventbrite, so its mark comes from Simple Icons (CC0).
// Eventbrite ignores UTM tags; its own `aff` code credits visits and ticket sales to these emails.
const SOCIAL: readonly { name: string; href: string; icon: string }[] = [
  { name: 'Facebook', href: 'https://www.facebook.com/BikeSiliconValley', icon: 'social-facebook-4aa676db1f370523.png' },
  { name: 'Instagram', href: 'https://www.instagram.com/bikesiliconvalley/', icon: 'social-instagram-2b45bfe056675a37.png' },
  { name: 'LinkedIn', href: 'https://www.linkedin.com/company/silicon-valley-bicycle-coalition/', icon: 'social-linkedin-944d6efc8c79ccda.png' },
  { name: 'YouTube', href: 'https://www.youtube.com/channel/UCp3awtOgzavPIVLWfjKGA9Q', icon: 'social-youtube-28cacb5f11175702.png' },
  { name: 'TikTok', href: 'https://www.tiktok.com/@bikesiliconvalley', icon: 'social-tiktok-1cb5d1739b4ff929.png' },
  { name: 'Eventbrite', href: 'https://www.eventbrite.com/o/silicon-valley-bicycle-coalition-21763925459?aff=membership', icon: 'social-eventbrite-d911f0a2b4b9f201.png' },
];
const SOCIAL_ICONS = `<p style="margin:0 0 12px; font-size:0; line-height:0;">${SOCIAL.map(
  ({ name, href, icon }) =>
    `<a href="${href}" style="display:inline-block; margin:0 6px; text-decoration:none;"><img src="${PHOTOS}/${icon}" width="32" height="32" alt="${name}" style="display:block; width:32px; height:32px; border:0;"></a>`,
).join('')}</p>`;
// The plain-text version names each link instead.
const SOCIAL_TEXT = `<p>${SOCIAL.map(({ name, href }) => `<a href="${href}">${name}</a>`).join(' · ')}</p>`;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
// Replaced with the email's own tags once it's rendered.
const UTM = '@UTM@';

const p = (text: string, margin = '0 0 16px'): string => `<p style="margin:${margin};">${text}</p>`;
const strong = (text: string): string => `<strong>${text}</strong>`;
const link = (url: string, text: string): string =>
  `<a class="em-link" href="${url}?${UTM}" style="color:#303030; text-decoration:underline; text-underline-offset:0.2em;">${text}</a>`;
const table = (style: string, body: string): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${style}">${body}</table>`;

// A sand box under an h2, so screen readers can jump between them.
const panel = (title: string, ...paragraphs: string[]): string => {
  const heading = `<h2 style="margin:0 0 12px; font-size:16px; line-height:1.5; font-weight:700;">${title}</h2>`;
  const body = heading + paragraphs.map((text, i) => p(text, i === paragraphs.length - 1 ? '0' : '0 0 12px')).join('');
  return table(
    'margin:0 0 24px;',
    `<tr><td class="em-panel em-text em-pad" style="background:#F0EBE8; border-radius:8px; padding:20px 24px; color:#303030; font-family:${FONT}; font-size:16px; line-height:1.5;">${body}</td></tr>`,
  );
};

const RENEW_BUTTON = `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 32px;"><tr><td style="background:#FFC20E; border-radius:300px; text-align:center;"><a href="${SUPPORT}/how-to-make-a-gift?${UTM}" style="display:inline-block; padding:16px 20.8px; color:#000000; font-family:${FONT}; font-size:16px; font-weight:400; line-height:1.25; text-decoration:none;">Renew Your Gift Today</a></td></tr></table>`;

const WHY_LINK = link(`${SUPPORT}/why-give`, 'Why Your Gift Matters');
const PERKS_LINK = link(`${SUPPORT}/celebrating-our-donors/donor-perks-and-discounts`, 'Donor Perks and Discounts');
const WHY = `${WHY_LINK} to see how your support sustains our work, strengthens our advocacy, and helps create safer, more accessible bicycling communities throughout San Mateo and Santa Clara Counties.`;
const PERKS = `${PERKS_LINK}, including exclusive savings at local, bike-friendly businesses.`;
const THANKS = 'Thank you for being part of the SVBC community and for helping create a Silicon Valley that values, includes, and encourages bicycling for all purposes and all people.';
const ALONGSIDE = 'We’re grateful to have you alongside us.';
const SUPPORT_TODAY = p(strong(link(SUPPORT, 'Your support today makes this work possible') + '.'));

const renewalOpening = (what: string, memberUntil: string): string =>
  p(`Thank you for standing with the Silicon Valley Bicycle Coalition and ${what}. Your annual support of SVBC is due for renewal. Your support stays active through ${memberUntil}. We hope you’ll renew your generosity and continue investing in safer streets and stronger, more connected communities.`);

const WHAT_WE_DO = ['Community. Safety. Advocacy. Education.', 'It’s what we do.'];
const SAFER = ['You can make biking safer for them.', 'Give the gift of safety with a donation to SVBC'];

const STAGES: Stage[] = [
  {
    key: 'welcomeDayAfter',
    slug: 'welcome-day-after',
    sequence: 'Welcome: day after',
    subject: 'You’re Making a Difference—Welcome to SVBC!',
    campaign: 'new-member-welcome-1',
    photo: 'group-ride-fee632d7804e237c.jpg',
    alt: 'A large group of people on bikes setting off together on a community ride.',
    band: WHAT_WE_DO,
    preheader: 'Thank you for your gift. Here’s how to get involved.',
    body: (v) => [
      p('Welcome to Silicon Valley Bicycle Coalition!'),
      p(`Thank you for your generous gift of ${strong(v.lastGiftAmount)} and for believing in a future where everyone can ride safely, confidently, and accessibly. By choosing to support SVBC, you’re doing more than making a donation—you’re investing in healthier communities, safer streets, and a more equitable future for all road users.`),
      p(`${strong('Your generosity makes this work possible.')} Because of supporters like you, we’re able to expand access to bicycling education, advocate for safer streets and connected communities, and create opportunities for more people to experience the freedom and wellness benefits of riding a bike.`),
      p(strong('We’re grateful to have you alongside us, and we’d love for you to be part of the community you’re helping make stronger.'), '0 0 24px'),
      panel('1. Discover the 5 Reasons Your Gift to SVBC Matters', `Explore ${WHY}`),
      panel(
        '2. Make a Difference in Your Community',
        `Whether you’re new to biking or a seasoned cyclist, explore our ${link(`${SITE}/resources/how-to-start`, 'Resource Page')} for cycling tips, commuting resources, and ideas for discovering more of Silicon Valley by bike.`,
        `Want to meet fellow cyclists, advocate for safer streets, and help shape the future of bicycling in your city? Join a ${link(`${SITE}/biketivism/local-teams`, 'Local Team')} and connect with neighbors who share your passion.`,
      ),
      panel(
        '3. Be Part of the Action',
        `From community outreach and educational events to our signature rides and advocacy efforts, there are so many ways to make a difference. Explore our ${link(VOLUNTEER, 'volunteer opportunities')} and ${link(VOLUNTEER, 'sign up for our biweekly volunteer newsletter')} to stay connected.`,
      ),
      p('I’m always happy to hear from you. My specialty is connecting people with opportunities to get involved! Thank you again for believing in our mission and investing in safer, healthier, and more connected communities.'),
      p('We are grateful to have you riding alongside us!'),
    ],
  },
  {
    key: 'welcome3Weeks',
    slug: 'welcome-3-weeks',
    sequence: 'Welcome: 3 weeks',
    subject: 'Together, We’re Building a Community',
    campaign: 'new-member-welcome-2',
    photo: 'learn-to-ride-5da69673467fa9fc.jpg',
    alt: 'An SVBC instructor in a safety vest coaching a young rider on a red bike.',
    band: WHAT_WE_DO,
    preheader: 'Meet the SVBC teams your support powers.',
    body: () => [
      p('Thank you again for being part of the Silicon Valley Bicycle Coalition community! For over 30 years, SVBC has championed bike-friendly communities and safer streets.'),
      p('Your generosity helps make our work possible, from advocating for safer streets and better biking infrastructure to expanding bicycling education and creating more opportunities for people to ride. Behind every initiative, community partnership, and advocacy win is a dedicated team working to make Silicon Valley a safer, healthier, and more connected place.'),
      p('We’d love to introduce you to the teams whose work you’re helping advance. Each brings unique expertise and passion to our shared mission.', '0 0 24px'),
      panel(
        'Meet the SVBC Teams Behind the Movement',
        `${strong(`${link(`${SITE}/learn-ride`, 'Programs Team')}:`)} Helps more people experience the joy and freedom of bicycling. From teaching bike safety and pedestrian skills to helping adults get started with bike commuting and organizing community rides, this team makes bicycling more accessible for people of all ages and abilities.`,
        `${strong(`${link(`${SITE}/biketivism/take-action`, 'Advocacy Team')}:`)} Works with communities, cities, and regional partners to make multimodal options, connectivity, and affordability priorities. SVBC advocates from the local to the state level to advance policies and programs that prioritize people-centered planning processes and design.`,
        `${strong(`${link(SUPPORT, 'Development &amp; Engagement Team')}:`)} Builds the relationships and resources that sustain the bike movement. From fundraising and donor stewardship to signature events and volunteer engagement, this team connects people who believe in our mission with opportunities to make a difference.`,
      ),
      p('Your generosity helps bring all of this work together. Every team plays an important role in advancing our mission, and your investment helps ensure they have the resources to keep moving this work forward.'),
      p('Thank you for being part of what makes this work possible. We’re grateful to have you alongside us!'),
    ],
    postscript: [
      p(`${strong(link(SUPPORT, 'Join and Support'))}: Discover all the ways you can support SVBC`, '0 0 4px'),
      p(`Explore ${strong(link(`${SUPPORT}/why-give`, 'how your gift makes a lasting impact'))}`, '0'),
    ],
  },
  {
    key: 'renewal3Weeks',
    slug: 'renewal-3-weeks',
    sequence: 'Renewal: 3 weeks before',
    subject: 'Your Continued Support Makes Safer Streets Possible',
    campaign: 'membership-renewal-3wk',
    photo: 'dad-and-kids-4befeab42ac78e31.jpg',
    alt: 'An adult riding with two kids in helmets on a bike path.',
    band: SAFER,
    preheader: 'Your annual support of SVBC is due for renewal.',
    body: (v) => [
      renewalOpening('helping build a stronger, safer bike community', v.memberUntil),
      p('Every day, we work to make that vision a reality. From advocating for protected bike lanes and safer crossings to expanding bicycling education and creating more opportunities for people to ride, your generosity helps turn community priorities into meaningful progress. As transportation needs evolve and new challenges emerge, your continued support gives us the flexibility to respond, pursue critical opportunities, and keep this work moving forward.'),
      SUPPORT_TODAY,
      p('Today, we invite you to make your most generous gift possible. Your increased support helps accelerate advocacy campaigns, expand community programs, and advance safer streets and more accessible transportation for all.', '0 0 24px'),
      RENEW_BUTTON,
      panel('The Impact of Giving:', `Explore ${WHY}`, `Discover ${PERKS}`),
      p(THANKS),
      p(ALONGSIDE),
    ],
  },
  {
    key: 'renewal1Week',
    slug: 'renewal-1-week',
    sequence: 'Renewal: 1 week before',
    subject: 'Renew Your Support. Move Our Mission Forward.',
    campaign: 'membership-renewal-1wk',
    photo: 'three-kids-ba228a1bbdab0f68.jpg',
    alt: 'Three smiling kids in bike helmets and SVBC jerseys.',
    band: SAFER,
    preheader: 'Renew your support and keep our mission moving forward.',
    body: (v) => [
      renewalOpening('supporting a stronger, safer bike community', v.memberUntil),
      p('For more than 30 years, SVBC has championed bike-friendly communities, innovative programs, and improved multimodal options throughout Silicon Valley and across the state. We’ll keep fighting for streets that prioritize people and safety, while providing free bike programs that equip the next generation with the skills to ride safely.'),
      p('Your gift champions SVBC’s advocacy, education, and community programs throughout San Mateo and Santa Clara Counties. Because of donors like you, we can work toward safer, more accessible communities and a region where everyone has access to safe, convenient, and affordable ways to get around.'),
      p('Every day, SVBC works to make our streets safer, our communities healthier, and our region more connected. But meaningful change doesn’t happen on its own—it happens because supporters like you invest in a future where everyone can move safely and confidently, whether walking, biking, or rolling.'),
      p(`Today, we invite you to make your most generous contribution possible and to explore all the ways you can ${strong(link(SUPPORT, 'join and support'))} SVBC as a donor. An increased investment can help accelerate essential advocacy campaigns, expand community programs, and build momentum for lasting change.`, '0 0 24px'),
      RENEW_BUTTON,
      panel('Your Impact &amp; Explore Donor Perks', `Explore ${WHY}`, `Discover ${PERKS}`),
      p(THANKS),
      p(ALONGSIDE),
    ],
  },
  {
    key: 'renewalDayOf',
    slug: 'renewal-day-of',
    sequence: 'Renewal: day of',
    subject: 'Today, Your Support Moves Us Forward',
    campaign: 'membership-renewal-dayof',
    photo: 'bike-lane-riders-9f6661495819b00b.jpg',
    alt: 'People on bikes riding together through a green-painted bike lane.',
    band: ['Want better bike lanes? Support SVBC!'],
    preheader: 'Renew today for safer streets and better bike lanes.',
    body: (v) => [
      renewalOpening('helping build a stronger, safer bike community', v.memberUntil),
      p('For more than 30 years, SVBC has championed bike-friendly communities, innovative programs, and improved multimodal options throughout Silicon Valley and across the state. With your support, that work continues. We’re fighting for streets that prioritize people and safety while providing free bicycling programs that equip the next generation with the skills and confidence to ride safely.'),
      SUPPORT_TODAY,
      p('SVBC’s advocacy, education, and community programs span throughout San Mateo and Santa Clara Counties. Because of donors like you, we can advance safer streets, expand access to bicycling, and help create a region where everyone has safe, convenient, and affordable ways to get around.'),
      p('Meaningful change doesn’t happen on its own. It happens when people like you invest in a future where everyone can move safely and confidently, whether walking, biking, or rolling.'),
      p('Today, we invite you to make your most generous contribution possible. An increased investment helps accelerate critical advocacy campaigns, expand community programs, and seize opportunities to create lasting change. Every gift moves us forward.', '0 0 24px'),
      RENEW_BUTTON,
      panel('Discover the Impact of Your Gift &amp; Enjoy Exclusive Donor Benefits', `Visit ${WHY}`, PERKS),
      p(`${THANKS} ${ALONGSIDE}`),
    ],
  },
  {
    key: 'lapsed',
    slug: 'lapsed',
    sequence: 'Lapsed: 1 week after',
    subject: 'We Miss You on the Road—Renew Your Support of SVBC',
    campaign: 'membership-lapsed',
    // TODO(Felicia): replace with her pick (a placeholder reused from welcome 1).
    photo: 'group-ride-fee632d7804e237c.jpg',
    alt: 'A large group of people on bikes setting off together on a community ride.',
    band: ['Safer streets don’t build themselves.', 'Renew your support of SVBC'],
    preheader: (v) => `Your SVBC membership ended on ${v.memberUntil}. Renew today to keep safer streets moving forward.`,
    body: (v) => [
      p(`Thank you for standing with the Silicon Valley Bicycle Coalition. Your annual support of SVBC ended on ${strong(v.memberUntil)}, and we’d love to keep you with us.`),
      p(`Your last gift of ${strong(v.lastGiftAmount)} helped advocate for protected bike lanes and safer crossings, teach kids and adults to ride with confidence, and bring neighbors together on rides across San Mateo and Santa Clara Counties.`),
      p('That work doesn’t pause. Cities across our region are deciding on budgets and street designs right now, and a strong community of supporters is what lets SVBC show up for every one of those decisions.'),
      p(`${strong(`${link(SUPPORT, 'Your support today makes this work possible')}.`)} Renewing takes just a minute.`, '0 0 24px'),
      RENEW_BUTTON,
      panel('The Impact of Giving:', `Explore ${WHY}`, `Discover ${PERKS}`),
      p('Already renewed? Thank you! Gifts by mail can take a few days to reach us, so please disregard this note.'),
      p(`${THANKS} ${ALONGSIDE}`),
    ],
  },
];

// The stages in send order, for the preview script.
export const STEWARDSHIP_STAGES: readonly { key: StageKey; slug: string; sequence: string; subject: string; campaign: string }[] =
  STAGES.map(({ key, slug, sequence, subject, campaign }) => ({ key, slug, sequence, subject, campaign }));

// The HTML above as plain text: paragraphs and table rows become blank-line breaks, a link becomes
// "text (url)", and entities are decoded.
function toText(html: string): string {
  return html
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g, (_all, href: string, text: string) => `${text} (${href})`)
    .replace(/<br>/g, '\n')
    .replace(/<\/(p|tr|h1|h2)>/g, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Dark mode follows member-portal's email layout; !important beats the inline light styles. The gold
// band, button and black header keep their colours. Narrow screens get 16px side padding.
const STYLE = [
  '@media (prefers-color-scheme: dark) {',
  '.em-wrap { background: #171415 !important; }',
  '.em-card { background: #2b2628 !important; }',
  '.em-panel { background: #3a3436 !important; }',
  '.em-text, .em-text a.em-link { color: #F5F5F5 !important; }',
  '.em-muted, .em-muted a { color: #B8B8B8 !important; }',
  '}',
  '@media (max-width: 480px) {',
  '.em-pad { padding-left: 16px !important; padding-right: 16px !important; }',
  '}',
].join(' ');

export function renderStewardshipEmail(stage: StageKey, values: EmailValues): RenderedEmail {
  const email = STAGES.find((candidate) => candidate.key === stage);
  if (email === undefined) throw new Error(`Unknown stewardship stage: ${stage}`);
  const [headline, subhead] = email.band;
  const v: EmailValues = {
    firstName: escapeHtml(values.firstName),
    lastGiftAmount: escapeHtml(values.lastGiftAmount),
    memberUntil: escapeHtml(values.memberUntil),
    unsubscribeUrl: escapeHtml(values.unsubscribeUrl),
  };
  const greeting = p(`Dear ${v.firstName === '' ? 'Friend' : v.firstName},`);
  const content = [
    greeting,
    ...email.body(v),
    p('With gratitude,'),
    p(`${strong('Felicia Ward')}<br>Development Director<br>Silicon Valley Bicycle Coalition`, '0 0 24px'),
  ].join('');
  const quote = '<em>“Nothing compares to the simple pleasure of riding a bike.”</em><br><strong>— John F. Kennedy</strong>';
  const postscript = (email.postscript ?? []).join('');
  const footer = `<p style="margin:0 0 8px;">Silicon Valley Bicycle Coalition · <a href="${SITE}/?${UTM}" style="color:#666666;">bikesiliconvalley.org</a><br>95 South Market Street, Suite 648, San Jose, <span style="white-space:nowrap;">CA 95113</span><br>A 501(c)(3) nonprofit organization · <span style="white-space:nowrap;">EIN 77-0338658</span></p><p style="margin:0;"><a href="${v.unsubscribeUrl}" style="color:#666666;">Unsubscribe from member emails</a></p>`;

  const cell = (classes: string, style: string, inner: string): string =>
    `<tr><td class="${classes}" style="background:#FFFFFF; ${style} font-family:${FONT}; font-size:16px; line-height:1.5;">${inner}</td></tr>`;
  const rows = [
    `<tr><td style="background:#000000; padding:24px; text-align:center; border-radius:8px 8px 0 0;"><a href="${SITE}/?${UTM}"><img src="${LOGO}" width="235" height="90" alt="Silicon Valley Bicycle Coalition" style="display:block; margin:0 auto; max-width:235px; width:100%; height:auto; border:0;"></a></td></tr>`,
    `<tr><td style="background:#FFC20E; font-size:0; line-height:0;"><img src="${PHOTOS}/${email.photo}" width="560" alt="${email.alt}" style="display:block; width:100%; max-width:560px; height:auto; border:0;"></td></tr>`,
    `<tr><td class="em-pad" style="background:#FFC20E; color:#000000; padding:16px 24px; text-align:center; font-family:${FONT}; font-size:24px; line-height:1.3; font-weight:500;"><h1 style="margin:0; font-size:24px; line-height:1.3; font-weight:500;">${headline}</h1>${subhead ? `<p style="margin:0; font-size:16px; font-weight:400;">${subhead}</p>` : ''}</td></tr>`,
    cell('em-card em-text em-pad', 'color:#303030; padding:32px 24px 8px;', content),
    cell('em-card em-text em-pad', 'color:#303030; padding:0 24px 32px; text-align:center;', quote),
    postscript === '' ? '' : cell('em-card em-text em-pad', 'color:#303030; padding:0 24px 24px;', postscript),
    `<tr><td class="em-card em-muted em-pad" style="background:#FFFFFF; color:#666666; padding:16px 24px 32px; border-radius:0 0 8px 8px; text-align:center; font-family:${FONT}; font-size:12px; line-height:1.5;">${SOCIAL_ICONS}${footer}</td></tr>`,
  ].join('');
  const withUtm = (text: string): string =>
    text.replaceAll(UTM, `utm_source=membership&amp;utm_medium=email&amp;utm_campaign=${email.campaign}`);
  // Hidden preview text; the &zwnj;&nbsp; run keeps clients from padding the preview with body text.
  const preheader = `<div style="display:none; max-height:0; overflow:hidden; mso-hide:all;">${typeof email.preheader === 'function' ? email.preheader(v) : email.preheader}${'&zwnj;&nbsp;'.repeat(60)}</div>`;
  const html = withUtm(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${email.subject}</title><style>${STYLE}</style></head><body style="margin:0; padding:0;">${preheader}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="em-wrap" style="background:#F0EBE8;"><tr><td align="center" style="padding:24px 16px;">${table('max-width:560px;', rows)}</td></tr></table></body></html>`,
  );
  const text = toText(withUtm([`<p>${headline}${subhead ? ` ${subhead}` : ''}</p>`, content, `<p>${quote}</p>`, postscript, SOCIAL_TEXT, footer].join('')));
  return { subject: email.subject, html, text };
}
