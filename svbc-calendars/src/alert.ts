// Slack reads &, < and > in message text as markup (a link, a mention, a channel-wide ping), and
// the last error is whatever an upstream calendar or Eventbrite answered. Escaped as Slack's docs
// say, and cut to a length a person would read.
const MAX_ERROR_LENGTH = 300;
export function slackText(value: string): string {
  const cut = value.length > MAX_ERROR_LENGTH ? `${value.slice(0, MAX_ERROR_LENGTH)}…` : value;
  return cut.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function sendFailureAlert(
  webhookUrl: string,
  sourceId: string,
  sourceName: string,
  consecutiveFailures: number,
  lastError: string
): Promise<void> {
  if (!webhookUrl) {
    console.error('svbc-calendars: Slack alert skipped, SLACK_WEBHOOK_URL is not configured');
    return;
  }
  // The streak counts fetch attempts, not days: the daily cron and every .ics cache MISS each make
  // one attempt (see calendarSource.ts), so 3 failures can happen within minutes.
  const text = `svbc-calendars: source "${slackText(sourceName)}" (${slackText(sourceId)}) has failed ${consecutiveFailures} consecutive fetch attempts. Last error: ${slackText(lastError)}`;
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      // Bounded like monday-backup's and mailchimp-sync's alerts: this is awaited on the .ics
      // cache-MISS path (calendarSource.ts), so a hung Slack webhook would otherwise hold a
      // subscriber's calendar fetch open indefinitely.
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error(`svbc-calendars: Slack alert POST failed: ${response.status} ${response.statusText}`);
    }
  } catch (err) {
    // The class only: a fetch error's text can carry the webhook URL, which is a secret.
    console.error(`svbc-calendars: Slack alert POST threw: ${err instanceof Error ? err.name : typeof err}`);
  }
}
