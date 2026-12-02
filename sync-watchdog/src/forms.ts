// form:<name> — the staff "Enter a gift" form on the Donations board still requires a monday login
// and shows only the questions it should (the rules: scripts/lib/donation-form.mjs, shared with
// scripts/check-donation-form.mjs). A Monday form view lists every column of its board, visible by
// default, and a new form view defaults to public, so either can change without anyone noticing.
// The form token is a secret (DONATION_FORM_TOKEN), not config: this repository is public, and the
// token is the whole link. Read through the monday-auth broker's ReadOnlyToken.
import { checkForm } from '../../scripts/lib/donation-form.mjs';
import { MONDAY_API_VERSION } from '../../monday-backup/src/monday/graphql';
import type { SubjectResult } from './checks';
import type { DonationFormWatch } from './config';

const API_URL = 'https://api.monday.com/v2';

// What the `form` query below returns; checkForm reads these fields.
export interface FormQuestion {
  id: string;
  type: string;
  title: string;
  visible: boolean;
  required: boolean;
  showIfRules?: { rules?: { conditions?: { building_block_id?: string; values?: string[] }[] }[] } | null;
  options?: { label: string; value: string; visible: boolean }[] | null;
}
export interface MondayForm {
  token?: string;
  active?: boolean;
  questions?: FormQuestion[];
  features?: { requireLogin?: { enabled?: boolean } | null } | null;
}

const TIMEOUT_MS = 30_000;

// The shape of the MONDAY_AUTH service binding (monday-auth's ReadOnlyToken entrypoint).
export interface MondayTokenSource {
  token(rejected?: string): Promise<string>;
}

// Returns the form, or null when Monday has no form for the token. Throws on anything else.
export type FormReader = (formToken: string) => Promise<MondayForm | null>;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function donationFormSubjects(
  watch: DonationFormWatch | undefined,
  formToken: string | undefined,
  read: FormReader | null,
): Promise<SubjectResult[]> {
  if (!watch) return [];
  const subject = `form:${watch.name}`;
  if (!formToken) return [{ subject, health: 'check-failed', error: 'DONATION_FORM_TOKEN is not set' }];
  if (!read) return [{ subject, health: 'check-failed', error: 'the MONDAY_AUTH binding is missing' }];
  try {
    const form = await read(formToken);
    if (form === null) return [{ subject, health: { ok: false, detail: 'no form found for DONATION_FORM_TOKEN (deleted, or the link was reset)' } }];
    const problems = checkForm(form);
    // Sorted so the detail only changes when the form does; src/run.ts re-posts when it changes.
    return [{ subject, health: problems.length === 0 ? { ok: true } : { ok: false, detail: problems.sort().join('; ') } }];
  } catch (err) {
    return [{ subject, health: 'check-failed', error: errorText(err) }];
  }
}

// The same query as scripts/check-donation-form.mjs. showIfRules is named show_if_rules from API
// version 2026-10.
const QUERY =
  'query ($token: String!) { form(formToken: $token) { token active questions { id type title visible required showIfRules options { label value visible } } features { requireLogin { enabled } } } }';

export function mondayFormReader(auth: MondayTokenSource, fetchImpl: typeof fetch = fetch): FormReader {
  return async (formToken) => {
    const post = (token: string) =>
      fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: token, 'API-Version': MONDAY_API_VERSION },
        body: JSON.stringify({ query: QUERY, variables: { token: formToken } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    let token = await auth.token();
    let res = await post(token);
    if (res.status === 401) {
      // A rejected token goes back to the broker for a fresh one, once.
      token = await auth.token(token);
      res = await post(token);
    }
    const body = (await res.json().catch(() => null)) as { data?: { form?: MondayForm | null }; errors?: { message?: string }[] } | null;
    if (!res.ok || body === null || body.errors) {
      const messages = body?.errors?.map((e) => e.message ?? '').join('; ');
      throw new Error(`monday API: HTTP ${res.status}${messages ? `: ${messages.slice(0, 300)}` : ''}`);
    }
    return body.data?.form ?? null;
  };
}
