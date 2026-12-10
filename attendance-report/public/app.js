// The staff page: options from /api/options, counts from POST /api/count. Every value from the
// server is set with textContent, never parsed as HTML.

const $ = (id) => document.getElementById(id);
const form = $('form');
const status = $('status');
const submit = $('submit');
let funderNames = new Map();

function setStatus(text, isError = false) {
  status.textContent = text;
  status.classList.toggle('error', isError);
}

function checkbox(container, name, value, label, checked) {
  const wrap = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.name = name;
  input.value = value;
  input.checked = checked;
  wrap.append(input, ' ', label);
  container.append(wrap);
}

const mode = () => form.querySelector('input[name="mode"]:checked').value;

function syncMode() {
  for (const [id, active] of [['funders', mode() === 'classes'], ['programs', mode() === 'programs']]) {
    const group = $(id);
    group.setAttribute('aria-disabled', String(!active));
    for (const input of group.querySelectorAll('input')) input.disabled = !active;
  }
}

function defaultDates() {
  const year = new Date().getFullYear();
  $('from').value = `${year}-01-01`;
  $('to').value = `${year}-12-31`;
}

function fillRows(tbody, rows) {
  tbody.replaceChildren(...rows.map((cells) => {
    const tr = document.createElement('tr');
    for (const cell of cells) {
      const td = document.createElement('td');
      td.textContent = String(cell);
      if (typeof cell === 'number') td.className = 'num';
      tr.append(td);
    }
    return tr;
  }));
}

const n = (x) => x.toLocaleString('en-US');
const plural = (count, one, many) => `${n(count)} ${count === 1 ? one : many}`;
const funderLabel = (key) => funderNames.get(key) ?? key;

function render(result, byFunder) {
  $('attendees').textContent = n(result.attendees.unique);
  $('registrants').textContent = n(result.registrants.unique);
  $('totals').textContent = `${plural(result.attendees.rows, 'check-in', 'check-ins')} and ${plural(result.registrants.rows, 'registration', 'registrations')} across ${plural(result.events.length, 'event', 'events')}.`;

  const unmatched = result.registrants.unmatched;
  $('unmatched').hidden = unmatched === 0;
  $('unmatched').textContent = `${plural(unmatched, 'registration has', 'registrations have')} no email and no People link; each is counted as a separate person.`;

  $('by-funder').hidden = !byFunder;
  $('funder-note').hidden = !byFunder || result.byFunder.length < 2;
  fillRows($('by-funder').tBodies[0], result.byFunder.map((r) => [funderLabel(r.key), r.attendees, r.registrants]));
  fillRows($('by-zip').tBodies[0], result.byZip.map((r) => [r.key || 'No zip', r.attendees, r.registrants]));

  $('events-summary').textContent = `Events counted (${result.events.length})`;
  fillRows($('events').tBodies[0], result.events.map((e) => [e.date, e.name, e.funders.map(funderLabel).join(', ') || '—', e.attended, e.registered]));
  $('results').hidden = false;
}

async function loadOptions() {
  const res = await fetch('/api/options', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`options: HTTP ${res.status}`);
  const { funders, programs } = await res.json();
  funderNames = new Map(funders.map((f) => [f.label, f.display]));
  for (const f of funders) checkbox($('funders'), 'funder', f.label, f.display, true);
  for (const p of programs) checkbox($('programs'), 'program', p, p, p === 'Public');
}

form.addEventListener('change', (e) => { if (e.target.name === 'mode') syncMode(); });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const picked = (name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => i.value);
  const body = mode() === 'classes'
    ? { from: $('from').value, to: $('to').value, mode: 'classes', funders: picked('funder') }
    : { from: $('from').value, to: $('to').value, mode: 'programs', programs: picked('program') };
  submit.disabled = true;
  setStatus('Counting… this reads Monday and can take a few seconds.');
  try {
    const res = await fetch('/api/count', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setStatus(data.error ?? `Something went wrong (HTTP ${res.status}).`, true); return; }
    render(data, body.mode === 'classes');
    setStatus('');
  } catch {
    setStatus('Could not reach the server. Check your connection and try again.', true);
  } finally {
    submit.disabled = false;
  }
});

defaultDates();
loadOptions().then(syncMode).catch(() => setStatus('Could not load the page’s options. Reload to try again.', true));
