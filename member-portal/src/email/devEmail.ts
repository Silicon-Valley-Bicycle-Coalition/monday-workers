import type {
  EmailSender,
  PortalReadyEmailSender,
  SendLetterReadyEmailParams,
  SendLoginEmailParams,
  SendOrgStatementReadyEmailParams,
  SendPortalReadyEmailParams,
} from './types';

// Local-preview-only EmailSender (see src/index.local.ts) — prints the link instead of sending
// mail, since local dev has no Cloudflare Email Sending domain onboarded. Copy the printed URL
// into the browser to complete login or open a letter-ready link.
export class ConsoleEmailSender implements EmailSender, PortalReadyEmailSender {
  async sendLoginEmail(params: SendLoginEmailParams): Promise<void> {
    // log-safety: allow — local-only (index.local.ts), never deployed; printing the address, link and code is the point.
    console.log(`\n[dev email] Login link for ${params.to} (${params.locale}):\n  ${params.loginUrl}\n  Code: ${params.code}\n`);
  }

  async sendLetterReadyEmail(params: SendLetterReadyEmailParams): Promise<void> {
    // log-safety: allow — local-only (index.local.ts), never deployed; printing the address and link is the point.
    console.log(
      `\n[dev email] "Your ${params.year} letter is ready" for ${params.donorName} <${params.to}>:\n  ${params.loginUrl}\n`
    );
  }

  async sendOrgStatementReadyEmail(params: SendOrgStatementReadyEmailParams): Promise<void> {
    // log-safety: allow — local-only (index.local.ts), never deployed; printing the address and link is the point.
    console.log(`\n[dev email] "${params.orgName}'s ${params.year} statement is ready" for <${params.to}>:\n  ${params.loginUrl}\n`);
  }

  async sendPortalReadyEmail(params: SendPortalReadyEmailParams): Promise<void> {
    // log-safety: allow — local-only (index.local.ts), never deployed; printing the address and link is the point.
    console.log(`\n[dev email] "Your member portal is ready" for ${params.name} <${params.to}>:\n  ${params.portalUrl}\n`);
  }
}
