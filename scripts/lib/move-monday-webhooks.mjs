// Moves a Worker's existing Monday webhooks to a new address (#379: workers.dev to
// bikesiliconvalley.org Custom Domains). Used by scripts/move-monday-webhooks.mjs.
//
// Monday signs each delivery with a JWT whose `aud` is the URL the webhook was registered at, and
// src/mondayJwt.ts compares it with the request URL. So a webhook can't be pointed at a new host:
// it has to be created again at the new URL, and the old one deleted.
//
// Monday's `webhooks(board_id)` returns id, event and config, never the URL. So a webhook is found
// by its board, event and watched column, the same keys the setup scripts use. A move only
// replaces what is there: if nothing matches, nothing is created, because a missing webhook may
// be on purpose (the mailchimp-sync sandbox sends nothing out, for example). If more than one
// matches, the move stops, because one of them may belong to another Worker.

// A spec's columnId: any column, and the new webhook watches the same column as the old one.
export const ANY_COLUMN = '*';

// Each Worker's Monday webhooks, read from its config/<env>.json. Same boards, events and columns
// as the Worker's setup script or README.
export const WORKERS = {
  'donation-rollups': {
    path: '/webhooks/monday/donations',
    hosts: { sandbox: 'https://rollups.workers.sandbox.bikesiliconvalley.org', production: 'https://rollups.workers.bikesiliconvalley.org' },
    specs(config) {
      const out = [];
      const add = (label, board, events) => {
        for (const event of events) out.push({ label, board: String(board), event, columnId: null });
      };
      for (const b of config.donationRollups.donationBoards) add('donations board', b.boardId, ['create_item', 'change_column_value', 'item_deleted', 'item_archived', 'item_restored']);
      for (const b of config.donationRollups.volunteerBoards ?? []) add('registrations board', b.boardId, ['create_item', 'change_column_value', 'item_deleted', 'item_restored']);
      if (config.affiliations?.employerSync) add('affiliations board', config.affiliations.boardId, ['create_item', 'change_column_value', 'item_deleted', 'item_restored']);
      return out;
    },
  },
  'people-reclassification': {
    path: '/webhooks/monday/promote',
    hosts: { sandbox: 'https://reclassify.workers.sandbox.bikesiliconvalley.org', production: 'https://reclassify.workers.bikesiliconvalley.org' },
    // The config names the Promote column by title, and the broker can't read columns, so this
    // matches the board's one change_specific_column_value webhook and keeps its column.
    specs(config) {
      const columnId = ANY_COLUMN;
      return [
        { label: 'People board', board: String(config.boards.live.boardId), event: 'change_specific_column_value', columnId },
        { label: 'People (Historical) board', board: String(config.boards.historical.boardId), event: 'change_specific_column_value', columnId },
      ];
    },
  },
  'mailchimp-sync': {
    path: '/webhooks/monday/donors',
    hosts: { sandbox: 'https://email.sandbox.bikesiliconvalley.org', production: 'https://email.bikesiliconvalley.org' },
    specs(config) {
      const out = [];
      for (const [label, board] of [['Donors board', config.monday.donorsBoardId], ['People (Historical) board', config.monday.historical.boardId]]) {
        for (const event of ['create_item', 'change_column_value']) out.push({ label, board: String(board), event, columnId: null });
      }
      return out;
    },
  },
  'benevity-import': {
    hosts: { sandbox: 'https://benevity.workers.sandbox.bikesiliconvalley.org', production: 'https://benevity.workers.bikesiliconvalley.org' },
    specs(config) {
      const board = String(config.monday.boards.benevityUploads);
      const uploads = config.benevityImport.uploadsBoard;
      const out = [{ label: 'Uploads file column', board, event: 'change_specific_column_value', columnId: uploads.fileColumn, path: '/webhooks/monday/benevity-upload' }];
      if (uploads.retry?.column) out.push({ label: 'Uploads Retry column', board, event: 'change_specific_column_value', columnId: uploads.retry.column, path: '/webhooks/monday/benevity-retry' });
      return out;
    },
  },
};

// The webhooks on a board that a spec stands for. Monday returns config as text such as
// `{"columnId" => "color_x"}`, so a column match looks for the quoted id in it.
export function matching(webhooks, { event, columnId }) {
  return webhooks.filter((w) => {
    if (w.event !== event) return false;
    const config = (w.config ?? '').trim();
    if (columnId === ANY_COLUMN) return columnOf(config) !== null;
    if (columnId) return config.includes(`"${columnId}"`);
    return config === '' || config === '{}' || config === 'null';
  });
}

// The column id in Monday's config text, or null.
export function columnOf(config) {
  return /"columnId"\s*(?:=>|:)\s*"([^"]+)"/.exec(config ?? '')?.[1] ?? null;
}

// The new URL for one spec. The secret rides in the query, as every setup script does.
export function newUrl(host, path, secret) {
  return `${host.replace(/\/$/, '')}${path}?secret=${encodeURIComponent(secret)}`;
}

// One spec: create the new webhook first, then delete the old one, so a failed create (Monday's
// challenge didn't reach the new address) leaves the old webhook running. Returns what happened.
export async function moveOne(webhooks, spec, url, { apply = true, log = () => {} } = {}) {
  const old = matching(await webhooks.list(spec.board), spec);
  const what = `${spec.event}${spec.columnId && spec.columnId !== ANY_COLUMN ? ` on column ${spec.columnId}` : ''} (${spec.label} ${spec.board})`;
  if (old.length === 0) {
    log(`no webhook for ${what}: nothing to move, nothing created`);
    return { status: 'none' };
  }
  if (old.length > 1) {
    log(`${old.length} webhooks match ${what} (${old.map((w) => w.id).join(', ')}): stopped, because one may belong to another Worker. Check them in Monday first.`);
    return { status: 'ambiguous', ids: old.map((w) => String(w.id)) };
  }
  const columnId = spec.columnId === ANY_COLUMN ? columnOf(old[0].config) : spec.columnId;
  const created = await webhooks.create({ board: spec.board, url, event: spec.event, config: columnId ? { columnId } : undefined });
  const removed = await webhooks.remove(old[0].id, what);
  if (removed === null || removed === undefined) {
    log(`created webhook ${created?.id} for ${what}, but Monday did not delete old webhook ${old[0].id}: only its creator can. Delete it with the token that made it.`);
    return { status: 'old-left', created: String(created?.id), old: String(old[0].id) };
  }
  log(apply ? `moved ${what}: new webhook ${created?.id}, deleted ${old[0].id}` : `would move ${what}: replace webhook ${old[0].id}`);
  return { status: 'moved', created: String(created?.id), old: String(old[0].id) };
}
