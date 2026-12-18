// SQL for scripts/end-sessions.mjs, the operator command that ends a person's portal access before
// it expires on its own: staff removed or corrected an email in Monday, merged a contact, or an
// address was compromised. It deletes the person's sessions and their unused sign-in and letter
// links (magic_link_tokens rows not yet used); a used row is already inert.
//
// The script passes plain SQL to `cf d1 query --sql`, with no bound parameters, so the one value
// interpolated is validated to a shape that can't carry SQL: a 64-hex-character hash or a numeric
// Monday item id.
// Strip-only TypeScript: the script imports it through Node's type stripping.

export type EndSessionsTarget = { kind: 'email'; emailHash: string } | { kind: 'person'; personItemId: string };

export interface EndSessionsSql {
  // One SELECT returning { sessions, links } counts, for the dry run.
  count: string;
  // The two DELETEs, sessions first.
  deletes: string[];
}

const HASH = /^[0-9a-f]{64}$/;
const ITEM_ID = /^[0-9]{1,20}$/;

function where(target: EndSessionsTarget, table: 'sessions' | 'magic_link_tokens'): string {
  if (target.kind === 'email') {
    if (!HASH.test(target.emailHash)) throw new Error('endSessions: emailHash must be 64 lowercase hex characters');
    return `${table}.email_hash = '${target.emailHash}'`;
  }
  if (!ITEM_ID.test(target.personItemId)) throw new Error('endSessions: person item id must be digits');
  // donor_item_ids is a JSON array of item id strings. An organization rep who signed in with a
  // work email may have none; their person is the personItemId of an org_grants entry instead
  // (src/orgs/grants.ts), so match that too.
  const id = target.personItemId;
  return (
    `(EXISTS (SELECT 1 FROM json_each(${table}.donor_item_ids) WHERE json_each.value = '${id}')` +
    ` OR (${table}.org_grants IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(${table}.org_grants) WHERE json_extract(json_each.value, '$.personItemId') = '${id}')))`
  );
}

export function endSessionsSql(target: EndSessionsTarget): EndSessionsSql {
  const sessions = where(target, 'sessions');
  const links = `${where(target, 'magic_link_tokens')} AND magic_link_tokens.used_at IS NULL`;
  return {
    count:
      `SELECT (SELECT COUNT(*) FROM sessions WHERE ${sessions}) AS sessions, ` +
      `(SELECT COUNT(*) FROM magic_link_tokens WHERE ${links}) AS links`,
    deletes: [`DELETE FROM sessions WHERE ${sessions}`, `DELETE FROM magic_link_tokens WHERE ${links}`],
  };
}
