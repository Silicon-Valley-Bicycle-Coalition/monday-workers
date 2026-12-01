// Plan first, write with --apply: the rule for every setup script that changes Monday.
//
// A setup script reads the boards it is pointed at and creates whatever is missing. Run against
// the wrong token or the wrong ids it would do that to the wrong account, so by default it only
// prints what it would do. `planFirst` wraps the script's own `graphql(query, variables)`: reads
// go through as before, and without --apply a mutation is printed instead of sent.
//
// A step that depends on something a skipped mutation would have created (the columns of a board
// that does not exist yet) can't be read either, so it is skipped the same way. Its result is a
// stand-in that prints as PLANNED wherever the script uses it: in a later variable, in a log
// line, in the config block the script prints at the end.

export const APPLY_FLAG = '--apply';
export const PLANNED = '(created with --apply)';

export function applyRequested(argv = process.argv) {
  return argv.includes(APPLY_FLAG);
}

// Stands in for the data a skipped call would have returned. Any property of it, any call on it
// and any item of it is the same stand-in; as text or JSON it is PLANNED; iterating it yields nothing.
function standIn() {
  const handler = {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => PLANNED;
      if (key === 'toJSON' || key === 'toString') return () => PLANNED;
      if (key === Symbol.iterator) return function* () {};
      if (key === 'then') return undefined; // not a thenable: `await` returns it as it is
      if (key === 'length') return 0;
      return proxy;
    },
    apply: () => proxy,
  };
  const proxy = new Proxy(function () {}, handler);
  return proxy;
}

const isMutation = (query) => /^\s*mutation\b/.test(query);
const mentionsPlanned = (query, variables) => query.includes(PLANNED) || (JSON.stringify(variables ?? null) ?? '').includes(PLANNED);

// `mutation ($board: ID!) { create_column(board_id: $board, …) { id } }` -> `create_column`.
export function operationName(query) {
  const body = query.slice(query.indexOf('{') + 1);
  return /^\s*(?:[A-Za-z_]\w*\s*:\s*)?([A-Za-z_]\w*)/.exec(body)?.[1] ?? 'request';
}

// One line per skipped call. Long values (a status column's label JSON) are cut so the plan reads.
function describe(query, variables) {
  const shown = Object.entries(variables ?? {}).map(([key, value]) => {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    return `${key}=${text.length > 80 ? `${text.slice(0, 77)}...` : text}`;
  });
  return `${operationName(query)}${shown.length > 0 ? ` (${shown.join(', ')})` : ''}`;
}

// graphql: the script's own request function. Returns one with the same shape, plus `.planned`:
// how many calls were skipped.
export function planFirst(graphql, { apply, name, log = (line) => console.error(line) }) {
  const wrapped = async (query, variables) => {
    if (apply) return graphql(query, variables);
    if (isMutation(query)) {
      wrapped.planned += 1;
      log(`${name}: would run ${describe(query, variables)}`);
      return standIn();
    }
    // A read of something only --apply would create.
    if (mentionsPlanned(query, variables)) return standIn();
    return graphql(query, variables);
  };
  wrapped.planned = 0;
  return wrapped;
}

// The same rule for the webhook helper (scripts/lib/broker-webhooks.mjs): list reads, create and
// remove are printed. The URL is not printed: its query carries the Worker's webhook secret.
// A webhook the plan deleted no longer shows in `list`, so the steps after a prune plan what
// they would really do: subscribe again. `remove` takes a second argument, a few words on what
// the webhook is, for the plan's line.
export function planWebhooks(webhooks, { apply, name, log = (line) => console.error(line) }) {
  if (apply) return Object.assign(webhooks, { planned: 0 });
  const removed = new Set();
  const planned = {
    planned: 0,
    list: async (board) => (await webhooks.list(board)).filter((w) => !removed.has(String(w.id))),
    async create({ board, event, config }) {
      planned.planned += 1;
      log(`${name}: would subscribe ${event} on board ${board}${config === undefined || config === null ? '' : ` (${typeof config === 'string' ? config : JSON.stringify(config)})`}`);
      return { id: PLANNED };
    },
    async remove(id, what = '') {
      planned.planned += 1;
      removed.add(String(id));
      log(`${name}: would delete webhook ${id}${what === '' ? '' : ` ${what}`}`);
      return { id };
    },
  };
  return planned;
}

// The script's last line.
export function planSummary(name, apply, planned, log = (line) => console.error(line)) {
  if (apply) return;
  log(planned === 0 ? `${name}: nothing to change.` : `${name}: plan only, nothing was written. ${planned} change${planned === 1 ? '' : 's'} above; re-run with ${APPLY_FLAG} to make ${planned === 1 ? 'it' : 'them'}.`);
}
