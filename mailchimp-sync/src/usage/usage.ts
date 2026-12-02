// What the Mailchimp account is billed on, for sync-watchdog's usage alert (the UsageReport
// entrypoint in src/index.ts). Read-only: it counts, it never writes, so it runs under any write
// switch. The key stays in this Worker; the watchdog only ever sees the numbers.
//
// Two bases, because the plans differ: Legacy Monthly bills on subscribed contacts, the current
// plans (Essentials, Standard, Premium) on subscribed + unsubscribed + non-subscribed contacts.
// Cleaned and archived contacts count on neither. Each is summed over every audience, because
// Mailchimp counts a person once per audience they're in.
//
// sendsThisMonth is the emails_sent of campaigns sent since the start of the UTC month, which is
// what a plan's monthly send limit mostly measures. Automation and Customer Journey emails also
// count toward that limit but aren't in /reports, so the number runs a little low.

export interface MailchimpUsage {
  subscribed: number;
  contacts: number; // subscribed + unsubscribed + non-subscribed
  audiences: number;
  sendsThisMonth: number;
  monthStart: string;
  readAt: string;
}

const REQUEST_TIMEOUT_MS = 15_000;
const STATUSES = ['subscribed', 'unsubscribed', 'transactional'] as const;

export async function readUsage(
  apiBaseUrl: string,
  apiKey: string,
  now: Date,
  fetchFn: typeof fetch = fetch.bind(globalThis),
): Promise<MailchimpUsage> {
  const auth = `Basic ${btoa(`anystring:${apiKey}`)}`;
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchFn(`${apiBaseUrl}${path}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    // The path holds ids and counts only; the response body is not echoed, it can hold addresses.
    if (!res.ok) throw new Error(`Mailchimp GET ${path.split('?')[0]} failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  };

  const { lists } = await get<{ lists: { id: string }[] }>('/lists?count=1000&fields=lists.id');
  let subscribed = 0;
  let contacts = 0;
  // One audience at a time, its three counts together: Mailchimp allows 10 connections at once.
  for (const { id } of lists) {
    const counts = await Promise.all(
      STATUSES.map((status) => get<{ total_items: number }>(`/lists/${id}/members?status=${status}&count=1&fields=total_items`)),
    );
    subscribed += counts[0]!.total_items;
    contacts += counts.reduce((sum, c) => sum + c.total_items, 0);
  }

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const { reports } = await get<{ reports: { emails_sent: number }[] }>(
    `/reports?count=1000&since_send_time=${encodeURIComponent(monthStart)}&fields=reports.emails_sent`,
  );
  const sendsThisMonth = reports.reduce((sum, r) => sum + r.emails_sent, 0);

  return { subscribed, contacts, audiences: lists.length, sendsThisMonth, monthStart, readAt: now.toISOString() };
}
