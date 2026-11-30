// Pure helpers for scripts/seed-member-emails-off.mjs, kept apart so vitest can cover them
// without Monday or Mailchimp.

/**
 * Lower-cased addresses of members who opted out of renewal reminders: tagged `tag`, or with the
 * Renewal Reminders interest present and false. A member whose interests lack the key is not an
 * opt-out (it was never set).
 */
export function optOutAddresses(members, { tag, interestId }) {
  const out = new Set();
  for (const m of members) {
    const tagged = (m.tags ?? []).some((t) => t.name === tag);
    const unticked = interestId ? m.interests?.[interestId] === false : false;
    if ((tagged || unticked) && m.email_address) out.add(m.email_address.trim().toLowerCase());
  }
  return out;
}

/**
 * Which People items need Member Emails Off ticked. Matches by Personal Email (case-insensitive,
 * trimmed); an item already ticked is skipped (a checkbox's text is non-empty when checked). An
 * address on two items ticks both. Holds item ids and counts, never an address.
 */
export function planSeed(optOuts, items, { emailColumn, offColumn }) {
  const matched = new Set();
  const itemIds = [];
  let alreadyOff = 0;
  for (const item of items) {
    const email = String(item[emailColumn] ?? '').trim().toLowerCase();
    if (!optOuts.has(email)) continue;
    matched.add(email);
    if (String(item[offColumn] ?? '').trim() !== '') alreadyOff += 1;
    else itemIds.push(String(item.id));
  }
  return { itemIds, addresses: optOuts.size, noPeopleMatch: optOuts.size - matched.size, alreadyOff };
}

/** Counts for a dry run's or an apply's summary. */
export function summarize(plan) {
  return { addresses: plan.addresses, noPeopleMatch: plan.noPeopleMatch, alreadyOff: plan.alreadyOff, toTick: plan.itemIds.length };
}
