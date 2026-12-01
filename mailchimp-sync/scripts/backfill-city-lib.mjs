// Pure helpers for scripts/backfill-city.mjs, kept apart so vitest can cover them without Monday
// or Mailchimp.

const address = (value) => String(value ?? '').trim().toLowerCase();
const text = (value) => String(value ?? '').trim();

/**
 * The city Monday holds for each address, lower-cased address → city. People owns an address it
 * holds, as in the Worker: Historical only supplies an address People doesn't have. An address
 * whose items on the owning board disagree about the city (blank ones aside) is ambiguous and
 * maps to null, so nothing is written for it. Items with no address or no city are ignored.
 */
export function mondayCities(people, historical = []) {
  const collect = (rows) => {
    const byAddress = new Map();
    for (const row of rows) {
      const email = address(row.email);
      const city = text(row.city);
      if (email === '' || city === '') continue;
      const seen = byAddress.get(email);
      if (seen === undefined) byAddress.set(email, city);
      else if (seen !== null && seen.toLowerCase() !== city.toLowerCase()) byAddress.set(email, null);
    }
    return byAddress;
  };
  const out = collect(people);
  const peopleAddresses = new Set(people.map((row) => address(row.email)).filter((email) => email !== ''));
  for (const [email, city] of collect(historical)) {
    if (!peopleAddresses.has(email)) out.set(email, city);
  }
  return out;
}

/**
 * Which Mailchimp members need their City field set to Monday's city. A member whose field
 * already holds exactly that city is left alone. `writes` holds addresses (the script needs them
 * for the member id) and must never be printed; the counts are what a run reports.
 */
export function planBackfill(members, cities, { tag }) {
  const writes = [];
  const counts = { members: members.length, noMondayCity: 0, ambiguous: 0, same: 0, fill: 0, caseOnly: 0, replace: 0 };
  for (const member of members) {
    const email = address(member.email_address);
    if (!cities.has(email)) { counts.noMondayCity += 1; continue; }
    const city = cities.get(email);
    if (city === null) { counts.ambiguous += 1; continue; }
    const current = text(member.merge_fields?.[tag]);
    if (current === city) { counts.same += 1; continue; }
    if (current === '') counts.fill += 1;
    else if (current.toLowerCase() === city.toLowerCase()) counts.caseOnly += 1;
    else counts.replace += 1;
    writes.push({ email, city, was: current });
  }
  return { writes, counts };
}
