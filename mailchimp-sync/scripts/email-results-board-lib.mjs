// Plan for the Member Email Results board (design: docs/superpowers/specs/2026-12-08-member-email-results-board-design.md).
// Pure: no network. The CLI (email-results-board.mjs) reads the board and applies the plan.
import { bareTitle } from '../../scripts/lib/column-titles.mjs';

export const BOARD_NAME = 'Member Email Results';
export const SANDBOX_WORKSPACE = '18210301';
export const PRODUCTION_WORKSPACE = '18201685';

// `key` is the name in the config's stewardship.results.columns; formulas have none (Monday
// computes them and the Worker never writes them).
export const COLUMN_SPECS = [
  { key: 'stage', title: 'Email', type: 'status' },
  { key: 'month', title: 'Month', type: 'date' },
  { key: 'sent', title: 'Sent', type: 'numbers' },
  { key: 'bounced', title: 'Bounced', type: 'numbers' },
  { key: 'spam', title: 'Reported as spam', type: 'numbers' },
  { key: 'unsubscribed', title: 'Unsubscribed', type: 'numbers' },
  { key: 'renewed', title: 'Renewed', type: 'numbers' },
  { key: 'gave', title: 'Gave a gift', type: 'numbers' },
  { key: 'registered', title: 'Attended an event', type: 'numbers' },
  { key: 'giftTotal', title: 'Gift total', type: 'numbers', settings: { unit: { symbol: '$' } } },
  { key: 'analytics', title: 'Google Analytics', type: 'link' },
  { key: 'updated', title: 'Updated', type: 'date' },
  { title: 'Bounce rate', type: 'formula', formula: 'IF({Sent}>0,ROUND({Bounced}/{Sent}*100,1),"")' },
  { title: 'Unsubscribe rate', type: 'formula', formula: 'IF({Sent}>0,ROUND({Unsubscribed}/{Sent}*100,1),"")' },
];

/**
 * What to create given the board's existing columns ({id, title, type}). Titles match through
 * bareTitle, so a 🔒-marked column counts as present. A column with the right title and the wrong
 * type is reported in `wrongType`, never planned again (a duplicate would break the Worker's lookup).
 * `labels` are the stewardship.plan.labels values: one Email status label per email.
 */
export function planBoard(existingColumns, { labels } = {}) {
  if (!Array.isArray(labels) || labels.length === 0) throw new Error('planBoard needs the stewardship email labels');
  const have = new Map(existingColumns.map((c) => [bareTitle(c.title), c]));
  const create = [];
  const wrongType = [];
  for (const spec of COLUMN_SPECS) {
    const found = have.get(spec.title);
    if (!found) {
      create.push(spec.type === 'status' ? { ...spec, settings: { labels: labels.map((label) => ({ label })) } } : spec);
    } else if (found.type !== spec.type) {
      wrongType.push({ id: found.id, title: found.title, have: found.type, want: spec.type });
    }
  }
  return { create, wrongType };
}

const PALETTE = ['#579bfc', '#fdab3d', '#9d50dd', '#ff7575', '#a1e3f6', '#ff5ac4', '#00c875', '#df2f4a', '#037f4c', '#ffcb00'];

/** The `defaults` JSON string create_column takes for one spec; formulas pass their expression with
 * each {Title} turned into {column id} through `idsByTitle`. */
export function columnDefaults(spec, idsByTitle = new Map()) {
  if (spec.type === 'status') {
    const labels = {};
    const colors = {};
    spec.settings.labels.forEach((l, i) => {
      labels[i] = l.label;
      const color = PALETTE[i % PALETTE.length];
      colors[i] = { color, border: color };
    });
    return JSON.stringify({ labels, labels_colors: colors });
  }
  if (spec.type === 'formula') return JSON.stringify({ formula: resolveFormula(spec.formula, idsByTitle) });
  if (spec.settings) return JSON.stringify(spec.settings);
  return undefined;
}

export function resolveFormula(formula, idsByTitle) {
  return formula.replace(/\{([^}]+)\}/g, (_, title) => {
    const id = idsByTitle.get(title);
    if (!id) throw new Error(`formula refers to "${title}", which is not on the board`);
    return `{${id}}`;
  });
}

/** The stewardship.results block (board and column ids) for the config, from the board's columns. */
export function resultsBlock(boardId, columns) {
  const byTitle = new Map(columns.map((c) => [bareTitle(c.title), c.id]));
  return {
    boardId: Number(boardId),
    columns: Object.fromEntries(COLUMN_SPECS.filter((s) => s.key).map((s) => [s.key, byTitle.get(s.title) ?? ''])),
  };
}

export function boardDescription(windowDays) {
  return [
    'One row per member email per month. Filled once a day by the mailchimp-sync Worker; do not edit the numbers.',
    'Sent: emails sent that month. Bounced: did not arrive. Reported as spam: the recipient marked it as spam.',
    `Unsubscribed, Renewed, Gave a gift and Attended an event count people who did it within ${windowDays} days after the send.`,
    'Attended an event counts people who registered in that window and were checked in at the event.',
    'Gave a gift counts one-time gifts received (renewal gifts included), not grants, contracts, sponsorships, event tickets, in-kind, matching gifts, auctions or bequests; Gift total is their dollars.',
    "Google Analytics opens the website visits the email drove. People can count under more than one email, so don't add a column up across emails.",
  ].join('\n');
}
