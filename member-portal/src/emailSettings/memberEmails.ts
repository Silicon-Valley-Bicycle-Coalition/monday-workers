// mailchimp-sync's MemberEmails entrypoint (service binding MEMBER_EMAILS on the portal's reader
// Worker): one person's Member Emails Off setting, which stops SVBC's welcome and renewal emails.
// The unsubscribe links' signing secret and the writes stay in mailchimp-sync, and its write
// switch governs them, not the portal's. Typed as the RPC it stands in for, like MONDAY_AUTH.
export interface MemberEmailsBinding {
  // The People item id an email link's token was signed for, or null.
  verify(token: string): Promise<string | null>;
  // Rejects when the setting can't be read.
  state(itemId: string): Promise<{ off: boolean }>;
  // 'saved' once the opt-out is recorded, even under a hold or with Monday down. `source` is
  // 'link' for a session an email link opened, 'portal' for a signed-in member.
  turnOff(itemId: string, stageSlug: string | null, source: 'link' | 'portal'): Promise<'saved'>;
  // 'held': nothing changed (mailchimp-sync's writes aren't on, or Monday failed); try again later.
  turnOn(itemId: string): Promise<'on' | 'held'>;
}

// The shape of a token mailchimp-sync signs (`<item id>.<HMAC-SHA256, base64url>`). Only a shape
// check, so nothing else is put in a page or sent to mailchimp-sync; verify() decides validity.
const TOKEN_SHAPE = /^[0-9]{1,20}\.[A-Za-z0-9_-]{43}$/;
export const isTokenShaped = (value: unknown): value is string => typeof value === 'string' && TOKEN_SHAPE.test(value);

// The link's `e`: the slug of the email it came in. Unsigned, and only labels the timeline entry.
const STAGE_SLUG = /^[a-z0-9-]{1,40}$/;
export const stageSlug = (value: unknown): string | null => (typeof value === 'string' && STAGE_SLUG.test(value) ? value : null);
