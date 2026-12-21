import { describe, it, expect } from 'vitest';
import production from './production.json';
import sandbox from './sandbox.json';
import { binding, configFor, domains, textBindings } from '../test/cloudflareConfig';

// Guards the "inbound only, no outbound data" rule at the repo level — same intent as
// member-portal/config/split.test.ts, scaled to this Worker's smaller config.

const SINK = 'sandbox@bikesiliconvalley.org';

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('config split: sinks', () => {
  it('fromName differs between production and sandbox', () => {
    expect(production.fromName).not.toBe(sandbox.fromName);
  });

  it('sandbox and production feedbackFormUrl are both real monday forms', () => {
    expect(sandbox.feedbackFormUrl).toMatch(/^https:\/\/forms\.monday\.com\/forms\//);
    expect(production.feedbackFormUrl).toMatch(/^https:\/\/forms\.monday\.com\/forms\//);
  });

  it('production and sandbox never point at the same form', () => {
    expect(sandbox.feedbackFormUrl).not.toBe(production.feedbackFormUrl);
  });

  it('production and sandbox read items from different boards', () => {
    expect(sandbox.board.boardId).not.toBe(production.board.boardId);
  });

  it('status write-back never targets the same board from both environments', () => {
    const boardOf = (c: { sendStatus: unknown }) => (c.sendStatus as { boardId?: string } | null)?.boardId;
    // Latent until both are configured (both ship null).
    if (boardOf(production) !== undefined && boardOf(sandbox) !== undefined) {
      expect(boardOf(sandbox)).not.toBe(boardOf(production));
    }
    expect(production).toHaveProperty('sendStatus');
    expect(sandbox).toHaveProperty('sendStatus');
  });

  it('the Text in Zoom link is never written to the same board from both environments', () => {
    const boardOf = (c: { textLink: unknown }) => (c.textLink as { boardId?: string } | null)?.boardId;
    // Latent until the sandbox has a board with the link column (it ships null).
    if (boardOf(production) !== undefined && boardOf(sandbox) !== undefined) {
      expect(boardOf(sandbox)).not.toBe(boardOf(production));
    }
    expect(production).toHaveProperty('textLink');
    expect(sandbox).toHaveProperty('textLink');
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('locks the EMAIL binding to exactly the sink address', () => {
    expect(binding(sandboxConfig, 'EMAIL')).toEqual({ type: 'send-email', allowedDestinationAddresses: [SINK] });
  });

  it('sets the text bindings the entrypoint reads, with the sink matching the allowlist', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', SANDBOX_EMAIL_SINK: SINK });
  });

  it('does not restrict production sends', () => {
    expect(binding(prodConfig, 'EMAIL')).toEqual({ type: 'send-email' });
  });

  it('never sets ENVIRONMENT in production — production must not load sandbox config', () => {
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
    expect(binding(prodConfig, 'SANDBOX_EMAIL_SINK')).toBeUndefined();
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('cloudflare.config.ts FLAGS binding', () => {
  const flagsId = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;

  it('binds FLAGS in production and sandbox to different namespaces', () => {
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });
});

describe('cloudflare.config.ts DB binding (#105 resend guard)', () => {
  const db = (config: typeof prodConfig) => binding(config, 'DB');

  it('binds DB in production and sandbox to different databases', () => {
    expect(db(prodConfig)?.type).toBe('d1');
    expect(db(prodConfig)?.name).toBe('svbc-bp-feedback-notify');
    expect(db(sandboxConfig)?.name).toBe('svbc-bp-feedback-notify-sandbox');
  });

  it('gives sandbox mode its own Custom Domain, so it never shares the production one (#379)', () => {
    expect(domains(prodConfig)).toEqual(['bp-feedback.workers.bikesiliconvalley.org']);
    expect(domains(sandboxConfig)).toEqual(['bp-feedback.workers.sandbox.bikesiliconvalley.org']);
  });

  it('sets a positive resend cooldown in both configs', () => {
    expect(production.resendCooldownHours).toBeGreaterThan(0);
    expect(sandbox.resendCooldownHours).toBeGreaterThan(0);
  });
});
