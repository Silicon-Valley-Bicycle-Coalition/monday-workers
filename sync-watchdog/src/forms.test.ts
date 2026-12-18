import { describe, it, expect } from 'vitest';
import { donationFormSubjects, mondayFormReader, type FormQuestion, type FormReader, type MondayForm, type MondayTokenSource } from './forms';

const WATCH = { name: 'enter-a-gift' };
const TOKEN = 'f'.repeat(32); // a made-up form token

const q = (id: string, title: string, required: boolean, over: Partial<FormQuestion> = {}): FormQuestion => ({
  id,
  type: 'ShortText',
  title,
  visible: true,
  required,
  showIfRules: null,
  options: null,
  ...over,
});
const when = (values: string[]) => ({ rules: [{ conditions: [{ building_block_id: 'status', values }] }] });

// A form that passes scripts/lib/donation-form.mjs: the expected questions, Pledged swapping the
// payment questions for Pledge date, a hidden 🔒 column, and login required.
const goodForm = (): MondayForm => ({
  active: true,
  questions: [
    q('name', 'Name', false),
    q('amount', 'Amount', true),
    q('status', 'Status', true, {
      type: 'SingleSelect',
      options: [
        { label: 'Received', value: '0', visible: true },
        { label: 'Pledged', value: '7', visible: true },
      ],
    }),
    q('pledge', 'Pledge date', true, { showIfRules: when(['7']) }),
    q('received', 'Date received', true, { showIfRules: when(['0']) }),
    q('gift', 'Gift Type', true, { type: 'SingleSelect' }),
    q('anon', 'Anonymous Donor', false),
    q('method', 'Payment Method', false, { type: 'SingleSelect', showIfRules: when(['0']) }),
    q('check', 'Check/Reference Number', false, { showIfRules: when(['0']) }),
    q('donor', 'Donor', false),
    q('campaign', 'Campaign', false),
    q('stream', '🔒 Funding Stream', false, { visible: false }),
  ],
  features: { requireLogin: { enabled: true } },
});
const reader = (form: MondayForm | null): FormReader => async () => form;

describe('donationFormSubjects', () => {
  it('does nothing without a donationForm config', async () => {
    expect(await donationFormSubjects(undefined, TOKEN, reader(goodForm()))).toEqual([]);
  });

  it('is healthy when the form matches and requires a login', async () => {
    expect(await donationFormSubjects(WATCH, TOKEN, reader(goodForm()))).toEqual([{ subject: 'form:enter-a-gift', health: { ok: true } }]);
  });

  it('is bad when the form is public', async () => {
    const form = goodForm();
    form.features = { requireLogin: { enabled: false } };
    const [r] = await donationFormSubjects(WATCH, TOKEN, reader(form));
    expect(r!.health).toEqual({ ok: false, detail: 'Require login to monday.com is off: the form is public to anyone with the link' });
  });

  it('is bad, with every problem in a stable order, when a column shows up and login is off', async () => {
    const form = goodForm();
    form.questions!.find((x) => x.id === 'stream')!.visible = true;
    form.features = {};
    const [r] = await donationFormSubjects(WATCH, TOKEN, reader(form));
    expect(r!.health).toEqual({
      ok: false,
      detail:
        'Require login to monday.com is off: the form is public to anyone with the link; ' +
        'unexpected visible question "🔒 Funding Stream" (stream): hide it, or add it to EXPECTED_QUESTIONS if staff should see it',
    });
  });

  it('is bad when Monday has no form for the token', async () => {
    const [r] = await donationFormSubjects(WATCH, TOKEN, reader(null));
    expect(r!.health).toMatchObject({ ok: false, detail: expect.stringContaining('no form found') });
  });

  it('reports check-failed when the token secret or the binding is missing, or the read throws', async () => {
    expect(await donationFormSubjects(WATCH, undefined, reader(goodForm()))).toEqual([
      { subject: 'form:enter-a-gift', health: 'check-failed', error: 'DONATION_FORM_TOKEN is not set' },
    ]);
    expect(await donationFormSubjects(WATCH, TOKEN, null)).toEqual([
      { subject: 'form:enter-a-gift', health: 'check-failed', error: 'the MONDAY_AUTH binding is missing' },
    ]);
    const throwing: FormReader = async () => {
      throw new Error('monday API: HTTP 403');
    };
    expect(await donationFormSubjects(WATCH, TOKEN, throwing)).toEqual([
      { subject: 'form:enter-a-gift', health: 'check-failed', error: 'monday API: HTTP 403' },
    ]);
  });
});

describe('mondayFormReader', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  function harness(responses: Response[]) {
    const sent: { auth: string | null; version: string | null; body: { query: string; variables: { token: string } } }[] = [];
    const asked: (string | undefined)[] = [];
    const auth: MondayTokenSource = {
      token: async (rejected) => {
        asked.push(rejected);
        return rejected ? 'fresh' : 'first';
      },
    };
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      sent.push({ auth: h.get('Authorization'), version: h.get('API-Version'), body: JSON.parse(String(init.body)) });
      return responses.shift()!;
    }) as unknown as typeof fetch;
    return { read: mondayFormReader(auth, fetchImpl), sent, asked };
  }

  it('sends the form token as a variable with the pinned API version and returns the form', async () => {
    const h = harness([json(200, { data: { form: goodForm() } })]);
    expect(await h.read(TOKEN)).toEqual(goodForm());
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.auth).toBe('first');
    expect(h.sent[0]!.version).toMatch(/^\d{4}-\d{2}$/);
    expect(h.sent[0]!.body.variables).toEqual({ token: TOKEN });
    expect(h.sent[0]!.body.query).not.toContain(TOKEN);
  });

  it('returns null when Monday answers with no form', async () => {
    const h = harness([json(200, { data: { form: null } })]);
    expect(await h.read(TOKEN)).toBeNull();
  });

  it('asks the broker for a fresh token once after a 401', async () => {
    const h = harness([json(401, {}), json(200, { data: { form: goodForm() } })]);
    expect(await h.read(TOKEN)).toEqual(goodForm());
    expect(h.asked).toEqual([undefined, 'first']);
    expect(h.sent.map((s) => s.auth)).toEqual(['first', 'fresh']);
  });

  it('throws on GraphQL errors and on HTTP errors, without the form token in the message', async () => {
    const errored = harness([json(200, { errors: [{ message: 'missing required scopes' }] })]);
    await expect(errored.read(TOKEN)).rejects.toThrow('monday API: HTTP 200: missing required scopes');
    const failed = harness([json(500, null)]);
    const err = await failed.read(TOKEN).catch((e: Error) => e);
    expect(String(err)).toContain('HTTP 500');
    expect(String(err)).not.toContain(TOKEN);
  });
});
