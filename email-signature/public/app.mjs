// Wires the signature page to the DOM. The logic lives in page.mjs (tested in Node) and the
// signatures come from signature.mjs, the renderer scripts/build-email-signature.mjs uses too.
import { changeNotice, COPIED_KEY, detailsFromForm, FIELDS, formMessages, loadSaved, plainText, STORAGE_KEY } from './page.mjs';
import { pacificDate, renderSignatures, validateTemplate } from './signature.mjs';

const form = document.getElementById('details');
const fieldsBox = document.getElementById('fields');
const copyButtons = [...document.querySelectorAll('[data-copy]')];
const panes = { full: document.getElementById('preview-full'), reply: document.getElementById('preview-reply'), dark: document.getElementById('preview-dark') };
const notice = document.getElementById('change-notice');
const statuses = { full: document.getElementById('status-full'), reply: document.getElementById('status-reply') };

// undefined while loading, the template (org lines, logo, campaign) once it has loaded.
let template;
// { revision, changedOn } of the loaded template.
let current;
let templateError = '';
let signatures = null;
const touched = new Set();

const storage = {
  read() {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  },
  write(values) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(values));
    } catch {
      // Private browsing or storage turned off: the page still works, it just won't remember.
    }
  },
  readCopied() {
    try {
      return localStorage.getItem(COPIED_KEY);
    } catch {
      return null;
    }
  },
  writeCopied(revision) {
    try {
      localStorage.setItem(COPIED_KEY, JSON.stringify({ revision }));
    } catch {
      // As above: no notice next time, which is the safe way to fail.
    }
  },
  clear() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // As above.
    }
  },
};

function buildFields(saved) {
  for (const f of FIELDS) {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const id = `field-${f.name}`;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = f.label;
    if (!f.required) {
      const optional = document.createElement('span');
      optional.className = 'optional';
      optional.textContent = ' (optional)';
      label.append(optional);
    }
    const describedBy = [];
    wrap.append(label);
    if (f.hint) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.id = `${id}-hint`;
      hint.textContent = f.hint;
      describedBy.push(hint.id);
      wrap.append(hint);
    }
    const input = document.createElement('input');
    Object.assign(input, { id, name: f.name, type: f.type, autocomplete: f.autocomplete, required: f.required, value: saved[f.name] ?? '' });
    input.spellcheck = false;
    if (f.inputmode) input.inputMode = f.inputmode;
    if (f.maxlength) input.maxLength = f.maxlength;
    const error = document.createElement('span');
    error.className = 'error';
    error.id = `${id}-error`;
    describedBy.push(error.id);
    input.setAttribute('aria-describedby', describedBy.join(' '));
    input.addEventListener('blur', () => {
      touched.add(f.name);
      update();
    });
    wrap.append(input, error);
    fieldsBox.append(wrap);
    if (input.value) touched.add(f.name);
  }
}

const formValues = () => Object.fromEntries(FIELDS.map(({ name }) => [name, form.elements[name].value]));

function update() {
  const values = formValues();
  storage.write(values);
  const details = detailsFromForm(values);
  const messages = formMessages(details);

  for (const { name } of FIELDS) {
    const input = form.elements[name];
    const shown = touched.has(name) ? messages[name] ?? '' : '';
    document.getElementById(`${input.id}-error`).textContent = shown;
    input.setAttribute('aria-invalid', shown ? 'true' : 'false');
  }

  signatures = null;
  let waiting;
  if (template === undefined) waiting = templateError || 'Loading…';
  else if (Object.keys(messages).length) waiting = 'Fill in the required details to see your signature.';
  else signatures = renderSignatures(details, template, { today: pacificDate(new Date()) });

  for (const [which, pane] of Object.entries(panes)) {
    if (signatures) {
      pane.classList.remove('pane-empty');
      pane.innerHTML = which === 'dark' ? signatures.full : signatures[which];
    } else {
      pane.classList.add('pane-empty');
      pane.textContent = which === 'dark' ? '' : waiting;
    }
  }
  for (const button of copyButtons) button.disabled = !signatures;
}

// The exact HTML and a text version, through the Clipboard API. Throws when the browser has no
// ClipboardItem or refuses clipboard access (a permission setting, an embedded browser).
async function writeClipboard(html) {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) throw new Error('no ClipboardItem');
  await navigator.clipboard.write([
    new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([plainText(html)], { type: 'text/plain' }),
    }),
  ]);
}

// The fallback: select the preview, as if drag-selected, and copy that selection. The browser puts
// the rendered signature on the clipboard as HTML, so it still pastes formatted. Returns false
// when even that is refused, leaving the signature selected for the person to copy.
function selectAndCopy(pane) {
  const range = document.createRange();
  range.selectNodeContents(pane);
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    if (!document.execCommand('copy')) return false;
  } catch {
    return false;
  }
  selection.removeAllRanges();
  return true;
}

function report(which, button, ok, text) {
  const status = statuses[which];
  status.className = `status ${ok ? 'ok' : 'fail'}`;
  status.textContent = text;
  if (!ok) return;
  button.textContent = 'Copied';
  setTimeout(() => {
    button.textContent = 'Copy';
    if (status.textContent === text) status.textContent = '';
  }, 2500);
}

async function copy(which, button) {
  const html = signatures?.[which];
  if (!html) return;
  try {
    await writeClipboard(html);
  } catch {
    if (!selectAndCopy(panes[which])) {
      report(which, button, false, 'Your browser blocked the Copy button. The signature is selected: press ⌘C (Mac) or Ctrl+C (Windows) to copy it.');
      return;
    }
  }
  // Only the new-email signature carries the banner, so only copying it brings the page up to date.
  if (which === 'full' && current) {
    storage.writeCopied(current.revision);
    notice.hidden = true;
  }
  report(which, button, true, 'Copied. Paste it into Gmail.');
}

async function loadTemplate() {
  try {
    const res = await fetch('api/template', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const loaded = await res.json();
    if (validateTemplate(loaded.template).length || typeof loaded.revision !== 'string' || typeof loaded.changedOn !== 'string') throw new Error('invalid template');
    template = loaded.template;
    current = { revision: loaded.revision, changedOn: loaded.changedOn };
    const text = changeNotice(storage.readCopied(), current);
    if (text) {
      notice.textContent = text;
      notice.hidden = false;
    }
  } catch {
    templateError = "Couldn't load the signature template. Reload the page to try again.";
  }
  update();
}

buildFields(loadSaved(storage.read()));
form.addEventListener('input', update);
form.addEventListener('submit', (event) => event.preventDefault());
for (const button of copyButtons) button.addEventListener('click', () => copy(button.dataset.copy, button));
document.getElementById('forget').addEventListener('click', () => {
  storage.clear();
  touched.clear();
  for (const { name } of FIELDS) form.elements[name].value = '';
  update();
  storage.clear();
});
update();
loadTemplate();
