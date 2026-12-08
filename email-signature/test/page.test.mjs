import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readCampaign, renderSignatures as cliRender } from '../../scripts/build-email-signature.mjs';
import { detailsFromForm, FIELDS, formMessages, loadSaved, plainText } from '../public/page.mjs';
import { renderSignatures } from '../public/signature.mjs';

const EXAMPLE_DIR = new URL('../../docs/email-branding/signature/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('example.json', EXAMPLE_DIR), 'utf8'));
const read = (name) => readFileSync(new URL(name, EXAMPLE_DIR), 'utf8').replace(/\n$/, '');
// The page's own campaign file, as the browser fetches it.
const campaign = JSON.parse(readFileSync(new URL('../public/campaign.json', import.meta.url), 'utf8')).campaign;

// What a form submits: every field, as strings, blank when left empty.
const asForm = (details) => Object.fromEntries(FIELDS.map(({ name }) => [name, details[name] === undefined ? '' : String(details[name])]));
const valid = { name: 'Sam Rider', title: 'Volunteer', email: 'sam@bikesiliconvalley.org', phone: '408 555 0100' };

test('the form has the fields the issue asks for, in order', () => {
  assert.deepEqual(FIELDS.map((f) => f.name), ['name', 'pronouns', 'title', 'email', 'phone', 'ext', 'meetingUrl']);
  assert.deepEqual(FIELDS.filter((f) => f.required).map((f) => f.name), ['name', 'title', 'email', 'phone']);
});

test('the page renders the same HTML as the CLI', () => {
  assert.deepEqual(campaign, readCampaign());
  const people = [example, valid, { ...valid, name: "Nguyễn <O'Brien> & \"Co\"", pronouns: 'she/her', meetingUrl: 'https://cal.example/sam?a=1&b=2' }];
  for (const person of people) {
    assert.deepEqual(renderSignatures(detailsFromForm(asForm(person)), campaign), cliRender(person, readCampaign()));
  }
  const page = renderSignatures(detailsFromForm(asForm(example)), campaign);
  assert.equal(page.full, read('full.html'));
  assert.equal(page.reply, read('reply.html'));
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
  const text = plainText(renderSignatures(example, campaign).reply);
  assert.ok(text.startsWith(`${example.name} (${example.pronouns}) · ${example.title}`));
  assert.doesNotMatch(text, /</);
});
