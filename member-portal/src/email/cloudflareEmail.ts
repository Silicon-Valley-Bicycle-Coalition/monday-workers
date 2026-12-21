import { escapeHtml } from '../views';
import { t } from '../i18n/t';
import { renderLetterEmailBody } from '../letters/letterEmailBody';
import { renderEmailLayout } from './layout';
import type {
  EmailSender,
  PortalReadyEmailSender,
  SendLoginEmailParams,
  SendLetterReadyEmailParams,
  SendOrgStatementReadyEmailParams,
  SendPortalReadyEmailParams,
} from './types';

export class CloudflareEmailSender implements EmailSender, PortalReadyEmailSender {
  constructor(
    private emailBinding: SendEmail,
    private fromAddress: string,
    private fromName: string,
    private logoUrl: string,
    private replyTo?: string
  ) {}

  async sendLoginEmail(params: SendLoginEmailParams): Promise<void> {
    // The code leads the subject so it shows in notifications and the inbox list. Seeing it there
    // is harmless: it only works in the browser that asked for it.
    const subject = `🚴 ${t(params.locale, 'email.subject', { code: params.code })}`;
    // WebKit's origin-bound one-time-code format; Apple Mail/Safari AutoFill offers the code from
    // this line, on this domain only.
    const domainBound = `@${params.domain} #${params.code}`;
    const codeIntro = t(params.locale, 'email.codeIntro');
    const codeHint = t(params.locale, 'email.codeHint', { minutes: String(params.ttlMinutes) });
    const loginButton = t(params.locale, 'email.loginButton');
    const body = renderEmailLayout({
      bodyHtml:
        `<p>${codeIntro}</p><p style="font-size:32px; font-weight:700; letter-spacing:6px;">${params.code}</p>` +
        `<p>${codeHint}</p><p><a href="${params.loginUrl}">${loginButton}</a></p>` +
        `<p>${escapeHtml(domainBound)}</p>`,
      bodyText: `${codeIntro}\n\n${params.code}\n\n${codeHint}\n\n${params.loginUrl}`,
      logoUrl: this.logoUrl,
      lastTextLine: domainBound,
    });
    await this.emailBinding.send({
      to: params.to,
      from: { email: this.fromAddress, name: this.fromName },
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
      subject,
      html: body.html,
      text: body.text,
    });
  }

  async sendLetterReadyEmail(params: SendLetterReadyEmailParams): Promise<void> {
    const template = params.bodyTemplate?.trim();
    const rendered = template
      ? renderLetterEmailBody(template, { donorName: params.donorName, year: params.year, loginUrl: params.loginUrl })
      : this.defaultLetterReadyBody(params);
    const employer = params.employerUrl ? this.employerAsk(params.locale, params.employerUrl) : null;
    const body = renderEmailLayout({
      bodyHtml: employer ? rendered.html + employer.html : rendered.html,
      bodyText: employer ? `${rendered.text}\n\n${employer.text}` : rendered.text,
      logoUrl: this.logoUrl,
    });
    await this.emailBinding.send({
      to: params.to,
      from: { email: this.fromAddress, name: this.fromName },
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
      // Subject is always ours, so it always follows the donor's locale — even when the body
      // comes from a staff template.
      subject: `🚴 ${t(params.locale, 'letterReady.subject', { year: String(params.year) })}`,
      html: body.html,
      text: body.text,
    });
  }

  async sendOrgStatementReadyEmail(params: SendOrgStatementReadyEmailParams): Promise<void> {
    const year = String(params.year);
    const vars = { org: params.orgName, year };
    const htmlVars = { org: escapeHtml(params.orgName), year };
    const link = t(params.locale, 'orgs.emailLink');
    const signIn = t(params.locale, 'orgs.emailSignIn');
    const body = renderEmailLayout({
      bodyHtml:
        `<p>${t(params.locale, 'orgs.emailBody', htmlVars)}</p>` +
        `<p><a href="${escapeHtml(params.loginUrl)}">${link}</a></p><p>${signIn}</p>`,
      bodyText: `${t(params.locale, 'orgs.emailBody', vars)}\n\n${link}: ${params.loginUrl}\n\n${signIn}`,
      logoUrl: this.logoUrl,
    });
    await this.emailBinding.send({
      to: params.to,
      from: { email: this.fromAddress, name: this.fromName },
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
      subject: `🚴 ${t(params.locale, 'orgs.emailSubject', vars)}`,
      html: body.html,
      text: body.text,
    });
  }

  async sendPortalReadyEmail(params: SendPortalReadyEmailParams): Promise<void> {
    const greeting = t(params.locale, 'portalReady.greeting', { name: params.name });
    const greetingHtml = t(params.locale, 'portalReady.greeting', { name: escapeHtml(params.name) });
    const bodyLine = t(params.locale, 'portalReady.body');
    const link = t(params.locale, 'portalReady.link');
    const signIn = t(params.locale, 'portalReady.signIn');
    const body = renderEmailLayout({
      bodyHtml:
        `<p>${greetingHtml}</p><p>${bodyLine}</p>` +
        `<p><a href="${escapeHtml(params.portalUrl)}">${link}</a></p><p>${signIn}</p>`,
      bodyText: `${greeting}\n\n${bodyLine}\n\n${link}: ${params.portalUrl}\n\n${signIn}`,
      logoUrl: this.logoUrl,
    });
    await this.emailBinding.send({
      to: params.to,
      from: { email: this.fromAddress, name: this.fromName },
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
      subject: `🚴 ${t(params.locale, 'portalReady.subject')}`,
      html: body.html,
      text: body.text,
    });
  }

  // Issue GL#127: donors request employer matches for last year's gifts in January–February, when
  // this email goes out. Appended after the body — staff template or built-in — so the letter
  // stays the first ask, and outside the template so staff can't drop it by accident.
  private employerAsk(locale: SendLetterReadyEmailParams['locale'], employerUrl: string): { html: string; text: string } {
    const prompt = t(locale, 'letterReady.employerPrompt');
    const link = t(locale, 'letterReady.employerLink');
    return {
      html: `<p>${prompt} <a href="${escapeHtml(employerUrl)}">${link}</a></p>`,
      text: `${prompt}\n${link}: ${employerUrl}`,
    };
  }

  private defaultLetterReadyBody(params: SendLetterReadyEmailParams): { html: string; text: string } {
    const year = String(params.year);
    const greeting = t(params.locale, 'letterReady.greeting', { donorName: params.donorName });
    const bodyLine = t(params.locale, 'letterReady.body', { year });
    const loginLink = t(params.locale, 'letterReady.loginLink');
    const expiry = t(params.locale, 'letterReady.expiry');
    const greetingHtml = t(params.locale, 'letterReady.greeting', { donorName: escapeHtml(params.donorName) });
    return {
      html: `<p>${greetingHtml}</p><p>${bodyLine}</p><p><a href="${params.loginUrl}">${loginLink}</a></p><p>${expiry}</p>`,
      text: `${greeting}\n\n${bodyLine} ${expiry}\n\n${params.loginUrl}`,
    };
  }
}
