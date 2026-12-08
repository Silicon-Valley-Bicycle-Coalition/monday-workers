import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readTemplate, renderSignatures as cliRender } from '../../scripts/build-email-signature.mjs';
import { changeNotice, COPIED_KEY, detailsFromForm, FIELDS, formMessages, formatDate, loadSaved, plainText } from '../public/page.mjs';
import { LIMITS, renderSignatures } from '../public/signature.mjs';

const EXAMPLE_DIR = new URL('../../docs/email-branding/signature/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('example.json', EXAMPLE_DIR), 'utf8'));
const read = (name) => readFileSync(new URL(name, EXAMPLE_DIR), 'utf8').replace(/\n$/, '');
const template = readTemplate();
const TODAY = '2026-12-08';

// What a form submits: every field, as strings, blank when left empty.
const asForm = (details) => Object.fromEntries(FIELDS.map(({ name }) => [name, details[name] === undefined ? '' : String(details[name])]));
const valid = { name: 'Sam Rider', title: 'Volunteer', email: 'sam@bikesiliconvalley.org', phone: '408 555 0100' };

test('the form has the fields the issue asks for, in order', () => {
  assert.deepEqual(FIELDS.map((f) => f.name), ['name', 'pronouns', 'title', 'email', 'phone', 'ext', 'meetingUrl']);
  assert.deepEqual(FIELDS.filter((f) => f.required).map((f) => f.name), ['name', 'title', 'email', 'phone']);
});

test('the page renders the same HTML as the CLI', () => {
  const people = [example, valid, { ...valid, name: "Nguyễn <O'Brien> & \"Co\"", pronouns: 'she/her', meetingUrl: 'https://cal.example/sam?a=1&b=2' }];
  for (const person of people) {
    assert.deepEqual(renderSignatures(detailsFromForm(asForm(person)), template, { today: TODAY }), cliRender(person, readTemplate(), { today: TODAY }));
  }
  const page = renderSignatures(detailsFromForm(asForm(example)), template, { today: TODAY });
  assert.equal(page.full, read('full.html'));
  assert.equal(page.reply, read('reply.html'));
});

test('the form\'s maxlength values are the renderer\'s limits', () => {
  for (const [name, max] of Object.entries(LIMITS)) assert.equal(FIELDS.find((f) => f.name === name).maxlength, max, name);
  assert.deepEqual(FIELDS.filter((f) => f.maxlength).map((f) => f.name).sort(), Object.keys(LIMITS).sort());
});

test('blank optional fields are left out, and every field is trimmed', () => {
  const details = detailsFromForm({ ...asForm(valid), name: '  Sam Rider ', pronouns: '', ext: ' ', meetingUrl: '' });
  assert.deepEqual(details, valid);
  assert.deepEqual(formMessages(details), {});
});

test('each problem gets one message, under its field', () => {
  const messages = formMessages(detailsFromForm({ ...asForm(valid), title: '', email: 'sam', phone: '555-0100', ext: 'ext. 200', meetingUrl: 'cal.example/sam' }));
  assert.deepEqual(Object.keys(messages).sort(), ['email', 'ext', 'meetingUrl', 'phone', 'title']);
  for (const message of Object.values(messages)) assert.doesNotMatch(message, /"/, 'written for a person, not a JSON file');
  assert.match(messages.ext, /digits/i);
  assert.match(messages.phone, /10/);
});

test('saved details load without throwing, keeping only form fields', () => {
  assert.deepEqual(loadSaved('{"name":"A","campaign":{"url":"x"},"x":1,"ext":200}'), { name: 'A' });
  assert.deepEqual(loadSaved('not json'), {});
  assert.deepEqual(loadSaved('null'), {});
  assert.deepEqual(loadSaved('[1]'), {});
  assert.deepEqual(loadSaved(null), {});
});

test('the plain-text copy reads as text', () => {
  assert.equal(plainText('<b>A</b> &amp; B<br>C &lt;d&gt; &quot;e&quot;&nbsp;f'), 'A & B\nC <d> "e" f');
  // Tags are dropped whole, even nested or broken ones, before entities are decoded once.
  assert.equal(plainText('a<b<i>>c'), 'ac');
  assert.equal(plainText('<scr<script>ipt>x'), 'x');
  const text = plainText(renderSignatures(example, template, { today: TODAY }).reply);
  assert.ok(text.startsWith(`${example.name} (${example.pronouns}) · ${example.title}`));
  assert.doesNotMatch(text, /</);
});

test('the change notice appears only for a returning visitor whose copied revision is out of date', () => {
  const current = { revision: '2', changedOn: '2026-12-08' };
  assert.equal(COPIED_KEY, 'svbc-signature-copied');
  assert.equal(changeNotice(null, current), null);
  assert.equal(changeNotice('{"revision":"1"}', current), 'The signature template changed on December 8, 2026. Copy your new-email signature again and paste it over the old one in Gmail.');
  assert.equal(changeNotice('{"revision":"2"}', current), null);
  assert.equal(changeNotice('garbage', current), null);
  assert.equal(changeNotice('{"revision":7}', current), null);
  assert.equal(changeNotice('null', current), null);
});

test('formatDate is the same in every time zone', () => {
  assert.equal(formatDate('2026-12-08'), 'December 8, 2026');
  assert.equal(formatDate('2027-01-01'), 'January 1, 2027');
});
