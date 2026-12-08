// Wires the admin page to the DOM. The logic lives in admin-logic.mjs (tested in Node) and the
// signatures come from signature.mjs, which the Worker serves here as /admin/signature.mjs: this
// page loads only /admin/ and /api/admin/ paths, never a staff one (another Access app).
import { SAMPLE_DETAILS, SOCIAL_ROWS, draftProblems, formFromTemplate, historyRows, problemText, templateFileName, templateFromForm } from './admin-logic.mjs';
import * as renderer from './signature.mjs';

const { pacificDate, renderSignatures, validateTemplate } = renderer;
const $ = (id) => document.getElementById(id);

const form = $('template-form');
const TEXT_FIELDS = ['campaignUrl', 'bannerUrl', 'bannerAlt', 'cta', 'endsOn', 'orgName', 'websiteLabel', 'websiteUrl', 'logoUrl', 'logoAlt'];
const pickers = { banner: $('bannerUrl'), logo: $('logoUrl') };
const panes = { full: $('preview-full'), reply: $('preview-reply'), dark: $('preview-dark') };
const publishButton = $('publish');
const saveButton = $('save');

// From GET /api/admin/state: { template, baseVersion, revision, hasDraft, current, history }.
let state = null;
let images = [];
// Image sizes the form carries but has no inputs for (see formFromTemplate).
let sizes = {};
let dirty = false;
let busy = false;
// Problems the server reported on the last save that the page's own check didn't find; cleared on edit.
let serverProblems = [];
let problems = [];
// The version open in the viewer: { version, template }.
let viewing = null;

// ---- API ----------------------------------------------------------------------------------------

// fetch, JSON in and out. Resolves { ok, status, body }; a network failure is status 0.
async function api(method, path, body, contentType = 'application/json') {
  const init = { method, cache: 'no-store', headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = contentType;
    init.body = contentType === 'application/json' ? JSON.stringify(body) : body;
  }
  try {
    const res = await fetch(path, init);
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      // Not JSON (a refusal page): the status says enough.
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

const failure = (r, doing) =>
  r.body?.error ?? (r.status === 0 ? `Couldn't reach the server to ${doing}. Check your connection and try again.` : `Couldn't ${doing} (HTTP ${r.status}). Reload and try again.`);

// ---- Form ---------------------------------------------------------------------------------------

function buildSocials() {
  const box = $('socials');
  for (let i = 0; i < SOCIAL_ROWS; i++) {
    const row = document.createElement('div');
    row.className = 'social-row';
    for (const [part, text, type] of [['label', 'label', 'text'], ['url', 'link', 'url']]) {
      const wrap = document.createElement('div');
      wrap.className = 'field';
      const label = document.createElement('label');
      label.htmlFor = `social-${i}-${part}`;
      label.textContent = `Social ${i + 1} ${text}`;
      const optional = document.createElement('span');
      optional.className = 'optional';
      optional.textContent = ' (optional)';
      label.append(optional);
      const input = Object.assign(document.createElement('input'), { id: `social-${i}-${part}`, name: `social-${i}-${part}`, type, spellcheck: false });
      if (part === 'label') input.placeholder = 'Instagram @bikesiliconvalley';
      else input.placeholder = 'https://';
      wrap.append(label, input);
      row.append(wrap);
    }
    box.append(row);
  }
}

function readForm() {
  const values = { campaignEnabled: form.elements.campaignEnabled.checked, ...sizes, socials: [] };
  for (const name of TEXT_FIELDS) values[name] = form.elements[name].value;
  for (let i = 0; i < SOCIAL_ROWS; i++) values.socials.push({ label: form.elements[`social-${i}-label`].value, url: form.elements[`social-${i}-url`].value });
  return values;
}

function writeForm(values) {
  form.elements.campaignEnabled.checked = values.campaignEnabled;
  sizes = { bannerWidth: values.bannerWidth, bannerHeight: values.bannerHeight, logoWidth: values.logoWidth, logoHeight: values.logoHeight };
  fillPicker('banner', values.bannerUrl);
  fillPicker('logo', values.logoUrl);
  for (const name of TEXT_FIELDS) if (name !== 'bannerUrl' && name !== 'logoUrl') form.elements[name].value = values[name];
  values.socials.forEach((s, i) => {
    form.elements[`social-${i}-label`].value = s.label;
    form.elements[`social-${i}-url`].value = s.url;
  });
}

const fileName = (url) => url.slice(url.lastIndexOf('/') + 1);

// The picker lists the uploaded images of its kind, newest first; a URL the list lacks (the list
// failed to load, or the template points elsewhere) stays as an option so nothing changes silently.
function fillPicker(kind, selected) {
  const select = pickers[kind];
  select.replaceChildren();
  const rows = images.filter((i) => i.kind === kind);
  if (!selected) select.append(new Option(`Choose a ${kind}`, ''));
  if (selected && !rows.some((r) => r.url === selected)) select.append(new Option(`Not an uploaded image: ${fileName(selected)}`, selected));
  for (const r of rows) select.append(new Option(`${fileName(r.url)} (shown ${r.display.width} × ${r.display.height})`, r.url));
  select.value = selected;
  showThumb(kind);
}

function showThumb(kind) {
  const select = pickers[kind];
  const thumb = $(`${select.id}-thumb`);
  if (select.value.startsWith('https://')) {
    thumb.src = select.value;
    thumb.hidden = false;
  } else {
    thumb.removeAttribute('src');
    thumb.hidden = true;
  }
}

// ---- Preview, problems, buttons -----------------------------------------------------------------

function setStatus(el, ok, text) {
  el.className = `${el.className.split(' ')[0]} ${ok ? 'ok' : 'fail'}`;
  el.textContent = text;
}

function update() {
  if (!state) return;
  const template = templateFromForm(readForm(), images);
  const today = pacificDate(new Date());
  problems = draftProblems(template, images, today, renderer);
  for (const p of serverProblems) if (!problems.includes(p)) problems.push(p);

  let signatures = null;
  if (!validateTemplate(template).length) {
    try {
      signatures = renderSignatures(SAMPLE_DETAILS, template, { today });
    } catch (err) {
      if (!problems.includes(err.message)) problems.push(err.message);
    }
  }
  for (const [which, pane] of Object.entries(panes)) {
    if (signatures) {
      pane.classList.remove('pane-empty');
      pane.innerHTML = which === 'dark' ? signatures.full : signatures[which];
    } else {
      pane.classList.add('pane-empty');
      pane.textContent = which === 'dark' ? '' : 'Fix the problems listed to see the preview.';
    }
  }

  const list = $('problems');
  list.replaceChildren(...problems.map((p) => Object.assign(document.createElement('li'), { textContent: problemText(p) })));
  $('problems-card').hidden = problems.length === 0;

  const nothingToPublish = !state.hasDraft && !dirty;
  publishButton.disabled = busy || problems.length > 0 || nothingToPublish;
  saveButton.disabled = busy;
  $('draft-note').textContent = state.hasDraft
    ? `${dirty ? 'Unsaved changes to the draft' : 'A saved draft'}, based on version ${state.baseVersion}.`
    : dirty
      ? `Unsaved changes to version ${state.current.version}. Save them as a draft, or publish.`
      : `This is version ${state.current.version} as published. Change something to start a draft.`;
}

function markDirty() {
  dirty = true;
  serverProblems = [];
  update();
}

// ---- History and viewer -------------------------------------------------------------------------

function button(text, className, onClick) {
  const b = Object.assign(document.createElement('button'), { type: 'button', className, textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

function renderHistory() {
  const body = $('history');
  body.replaceChildren();
  for (const row of historyRows(state.history)) {
    const tr = document.createElement('tr');
    if (viewing?.version === row.version) tr.className = 'viewing';
    const version = document.createElement('td');
    version.textContent = String(row.version);
    if (row.version === state.current.version) {
      const tag = Object.assign(document.createElement('span'), { className: 'current-tag', textContent: 'Live' });
      version.append(tag);
    }
    const cells = [row.when, row.by, row.note].map((t) => Object.assign(document.createElement('td'), { textContent: t }));
    const actions = Object.assign(document.createElement('td'), { className: 'row-actions' });
    actions.append(button('View', 'link-button', () => view(row.version)));
    actions.append(button('Download JSON', 'link-button', () => downloadVersion(row.version)));
    if (row.version !== state.current.version) actions.append(button('Restore', 'link-button', () => restore(row.version)));
    tr.append(version, ...cells, actions);
    body.append(tr);
  }
}

async function fetchVersion(n) {
  if (viewing?.version === n) return viewing;
  const r = await api('GET', `/api/admin/versions/${n}`);
  if (!r.ok) {
    setStatus($('history-status'), false, failure(r, `load version ${n}`));
    return null;
  }
  return { version: r.body.version, template: r.body.template };
}

async function view(n) {
  const v = await fetchVersion(n);
  if (!v) return;
  viewing = v;
  $('viewer-heading').textContent = `Version ${v.version}`;
  const pane = $('viewer-full');
  try {
    pane.classList.remove('pane-empty');
    pane.innerHTML = renderSignatures(SAMPLE_DETAILS, v.template, { today: pacificDate(new Date()) }).full;
  } catch (err) {
    pane.classList.add('pane-empty');
    pane.textContent = problemText(err.message);
  }
  $('viewer').hidden = false;
  renderHistory();
  $('viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function download(version, template) {
  const blob = new Blob([JSON.stringify(template, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: templateFileName(version) });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadVersion(n) {
  const v = await fetchVersion(n);
  if (v) download(v.version, v.template);
}

// ---- Writes -------------------------------------------------------------------------------------

async function withBusy(fn) {
  busy = true;
  update();
  try {
    return await fn();
  } finally {
    busy = false;
    update();
  }
}

async function save() {
  const status = $('save-status');
  const template = templateFromForm(readForm(), images);
  const r = await api('PUT', '/api/admin/draft', { template, baseVersion: state.baseVersion, revision: state.revision });
  if (!r.ok) {
    // 409: another admin saved, or a version was published; the server's message says which.
    setStatus(status, false, failure(r, 'save the draft'));
    return false;
  }
  state.revision = r.body.revision;
  state.hasDraft = true;
  dirty = false;
  serverProblems = Array.isArray(r.body.problems) ? r.body.problems : [];
  setStatus(status, true, serverProblems.length ? 'Draft saved. Fix the problems listed before publishing.' : 'Draft saved.');
  return true;
}

async function publish() {
  const status = $('save-status');
  if (dirty && !(await save())) return;
  const r = await api('POST', '/api/admin/publish', { baseVersion: state.baseVersion, revision: state.revision });
  if (r.status === 422 && Array.isArray(r.body?.problems)) {
    serverProblems = r.body.problems;
    setStatus(status, false, 'Not published. Fix the problems listed.');
    return;
  }
  if (!r.ok) {
    setStatus(status, false, failure(r, 'publish'));
    return;
  }
  if (!(await reload())) return;
  setStatus(status, true, `Published version ${r.body.version}. Staff see a notice to copy their signature again.`);
}

async function restore(n) {
  if (!confirm(`Restoring publishes version ${n} as a new version and discards the current draft.`)) return;
  const status = $('history-status');
  await withBusy(async () => {
    const r = await api('POST', '/api/admin/restore', { version: n, baseVersion: state.current.version });
    if (r.status === 422 && Array.isArray(r.body?.problems)) {
      setStatus(status, false, `Version ${n} can't be restored: ${r.body.problems.map(problemText).join('; ')}`);
      return;
    }
    if (!r.ok) {
      setStatus(status, false, failure(r, `restore version ${n}`));
      return;
    }
    if (!(await reload())) return;
    setStatus(status, true, `Restored version ${n} as version ${r.body.version}.`);
  });
}

async function upload(input) {
  const kind = input.dataset.upload;
  const file = input.files?.[0];
  const status = $(`${kind}-upload-status`);
  input.value = '';
  if (!file) return;
  setStatus(status, true, 'Uploading…');
  await withBusy(async () => {
    const r = await api('POST', `/api/admin/images?kind=${kind}`, file, file.type || 'application/octet-stream');
    if (!r.ok) {
      setStatus(status, false, failure(r, 'upload the image'));
      return;
    }
    await loadImages();
    const values = readForm();
    values[kind === 'banner' ? 'bannerUrl' : 'logoUrl'] = r.body.url;
    writeForm(values);
    setStatus(status, true, r.status === 201 ? 'Uploaded and selected.' : 'That image was already uploaded. It is selected.');
    dirty = true;
    serverProblems = [];
  });
}

// ---- Load ---------------------------------------------------------------------------------------

async function loadImages() {
  const r = await api('GET', '/api/admin/images');
  if (!r.ok || !Array.isArray(r.body)) throw new Error(failure(r, 'load the images'));
  images = r.body;
}

async function load() {
  const [s] = await Promise.all([api('GET', '/api/admin/state'), loadImages()]);
  if (!s.ok || !s.body?.template) throw new Error(failure(s, 'load the template'));
  state = s.body;
  dirty = false;
  serverProblems = [];
  if (viewing && !state.history.some((h) => h.version === viewing.version)) viewing = null;
  writeForm(formFromTemplate(state.template));
  renderHistory();
  update();
}

function showLoadError(err) {
  const box = $('load-error');
  box.textContent = err.message;
  box.hidden = false;
}

// After a publish or restore: false (with the error shown) if the page couldn't reload its state.
async function reload() {
  try {
    await load();
    return true;
  } catch (err) {
    showLoadError(err);
    return false;
  }
}

buildSocials();
form.addEventListener('input', (event) => {
  if (event.target.type === 'file') return;
  if (event.target.tagName === 'SELECT') showThumb(event.target.dataset.kind);
  markDirty();
});
form.addEventListener('change', (event) => {
  if (event.target.type === 'file') upload(event.target);
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await withBusy(save);
});
publishButton.addEventListener('click', () => withBusy(publish));
$('viewer-close').addEventListener('click', () => {
  viewing = null;
  $('viewer').hidden = true;
  renderHistory();
});
$('viewer-download').addEventListener('click', () => viewing && download(viewing.version, viewing.template));
addEventListener('beforeunload', (event) => {
  if (dirty) event.preventDefault();
});

load().catch(showLoadError);
