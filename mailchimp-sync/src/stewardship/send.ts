import type { StewardshipConfig } from '../types';

// Sends one rendered stewardship email through the EMAIL (Email Service) binding. The caller renders
// the copy (emails.ts), builds the unsubscribe URL and picks the binding (the sandbox wrapper in
// sandboxBinding.ts outside production). A failure is thrown as is; classifySendError
// (../email/sendErrors.ts) says what it means. No address is logged here.
export async function sendStewardshipEmail(
  binding: SendEmail,
  email: StewardshipConfig['email'],
  to: string,
  rendered: { subject: string; html: string; text: string },
  unsubscribeUrl: string,
): Promise<void> {
  await binding.send({
    to,
    from: { email: email.from, name: email.fromName },
    replyTo: email.replyTo,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      // No Feedback-ID: Email Service generates that header itself and rejects a send that sets
      // one (E_VALIDATION_ERROR; REST code 10202). Its header reference lists what a message may set.
    },
  });
}
