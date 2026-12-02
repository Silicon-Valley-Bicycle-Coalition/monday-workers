import { describe, it, expect, vi, afterEach } from 'vitest';
import { verifyCode, MAX_CODE_ATTEMPTS, resetGlobalFailureAlert } from './verifyCode';
import { sha256Hex } from '../crypto/hash';
import { clientHash } from '../db/loginAttempts';
import * as hash from '../crypto/hash';
import type { MagicLinkTokenStore } from '../db/tokens';
import type { CodeFailureStore } from '../db/codeFailures';
import type { SessionStore } from '../db/sessions';

const now = () => new Date('2026-08-22T12:00:00.000Z');
const REQUEST_ID = 'req-1';
const CODE = '12345678';
const EMAIL_HASH = 'e'.repeat(64);

// attempt: false = no usable row; noSlot = a failure budget is spent (the caller refuses).
async function setup(opts: { attempt?: boolean; noSlot?: boolean; claim?: boolean; globalFailures?: number } = {}) {
  const codeHash = await sha256Hex(`${REQUEST_ID}:${CODE}`);
  const failureSlot = opts.noSlot ? null : 77;
  const tokenStore: MagicLinkTokenStore = {
    createToken: vi.fn(),
    consumeToken: vi.fn(),
    takeCodeAttempt: vi.fn().mockResolvedValue(opts.attempt === false ? null : { codeHash, emailHash: EMAIL_HASH, failureSlot }),
    claimByRequest: vi.fn().mockResolvedValue(opts.claim === false ? null : { donorItemIds: ['d1'], emailHash: EMAIL_HASH, orgGrants: [] }),
  };
  const codeFailureStore: CodeFailureStore = {
    releaseFailure: vi.fn().mockResolvedValue(undefined),
    countSince: vi.fn().mockResolvedValue(opts.globalFailures ?? 0),
  };
  const sessionStore: SessionStore = { createSession: vi.fn().mockResolvedValue(undefined), getSession: vi.fn(), deleteSession: vi.fn() };
  const verifiedEmailStore = { recordVerified: vi.fn().mockResolvedValue(undefined) };
  const deps = { tokenStore, codeFailureStore, sessionStore, verifiedEmailStore, sessionTtlHours: 24, emailDailyMaxPerAddress: 25, codeFailuresPerClientDaily: 10, codeFailuresPerAddressDaily: 50, codeFailuresGlobalHourlyAlert: 50, now };
  return { deps, tokenStore, codeFailureStore, sessionStore };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetGlobalFailureAlert();
});

describe('verifyCode', () => {
  it('returns null and claims nothing when there is no usable row (unknown, expired, used, or out of tries)', async () => {
    const s = await setup({ attempt: false });
    expect(await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps)).toBeNull();
    expect(s.codeFailureStore.releaseFailure).not.toHaveBeenCalled();
    expect(s.tokenStore.claimByRequest).not.toHaveBeenCalled();
  });

  it('counts the attempt and reserves a failure slot in one store call', async () => {
    const s = await setup();
    await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps);
    expect(s.tokenStore.takeCodeAttempt).toHaveBeenCalledTimes(1);
    expect(s.tokenStore.takeCodeAttempt).toHaveBeenCalledWith(await sha256Hex(REQUEST_ID), '2026-08-22T12:00:00.000Z', MAX_CODE_ATTEMPTS, {
      sinceISO: '2026-08-21T12:00:00.000Z',
      clientHash: await clientHash('client-1'),
      perClient: 10,
      perAddress: 50,
    });
    expect(MAX_CODE_ATTEMPTS).toBe(5);
  });

  // The enumeration guard: a request that matched no donor has no row, and must cost the same as one
  // that did — one store call and the presented code's hash either way.
  it('hashes the presented code whether or not the request has a row', async () => {
    for (const attempt of [true, false]) {
      const s = await setup({ attempt });
      const spy = vi.spyOn(hash, 'sha256Hex');
      await verifyCode(REQUEST_ID, '00000000', 'client-1', s.deps);
      expect(spy).toHaveBeenCalledWith(`${REQUEST_ID}:00000000`);
      expect(s.tokenStore.takeCodeAttempt).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    }
  });

  it('refuses, even with the right code, when a failure budget is spent', async () => {
    const s = await setup({ noSlot: true });
    expect(await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps)).toBeNull();
    expect(s.codeFailureStore.releaseFailure).not.toHaveBeenCalled();
    expect(s.tokenStore.claimByRequest).not.toHaveBeenCalled();
    expect(s.sessionStore.createSession).not.toHaveBeenCalled();
  });

  it('keeps its reserved slot for a wrong code', async () => {
    const s = await setup();
    expect(await verifyCode(REQUEST_ID, '00000000', 'client-1', s.deps)).toBeNull();
    expect(s.codeFailureStore.releaseFailure).not.toHaveBeenCalled();
    expect(s.tokenStore.claimByRequest).not.toHaveBeenCalled();
  });

  it('releases its slot, claims the row and starts a session for the right code', async () => {
    const s = await setup();
    const token = await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(s.codeFailureStore.releaseFailure).toHaveBeenCalledWith(77);
    expect(s.tokenStore.claimByRequest).toHaveBeenCalledWith(await sha256Hex(REQUEST_ID), '2026-08-22T12:00:00.000Z');
    expect(s.sessionStore.createSession).toHaveBeenCalledTimes(1);
  });

  it('returns null when the link already claimed the row', async () => {
    const s = await setup({ claim: false });
    expect(await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps)).toBeNull();
    expect(s.sessionStore.createSession).not.toHaveBeenCalled();
  });

  describe('global wrong-code alert', () => {
    // Every refusal, row or not, does the same count, so the guard's timing stays uniform.
    it('counts the last hour on every refusal, with or without a row', async () => {
      for (const attempt of [true, false]) {
        const s = await setup({ attempt });
        await verifyCode(REQUEST_ID, '00000000', 'client-1', s.deps);
        expect(s.codeFailureStore.countSince).toHaveBeenCalledWith('2026-08-22T11:00:00.000Z');
      }
    });

    it('does not count on a right code', async () => {
      const s = await setup();
      await verifyCode(REQUEST_ID, CODE, 'client-1', s.deps);
      expect(s.codeFailureStore.countSince).not.toHaveBeenCalled();
    });

    it('logs when the hour is at or over the threshold, never below it', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const [count, logs] of [[49, false], [50, true], [73, true]] as const) {
        resetGlobalFailureAlert();
        errorSpy.mockClear();
        const s = await setup({ globalFailures: count });
        expect(await verifyCode(REQUEST_ID, '00000000', 'client-1', s.deps)).toBeNull();
        expect(errorSpy.mock.calls.length).toBe(logs ? 1 : 0);
        if (logs) expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${count} wrong sign-in codes across all addresses`));
      }
    });

    // Concurrent guesses can skip any particular count, so the alert can't hinge on hitting one.
    it('logs once per interval while the spike lasts, then again after it', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let at = new Date('2026-08-22T12:00:00.000Z').getTime();
      for (const [advanceMs, logs] of [[0, true], [60_000, false], [9 * 60_000, true], [60_000, false]] as const) {
        at += advanceMs;
        errorSpy.mockClear();
        const s = await setup({ globalFailures: 120 });
        await verifyCode(REQUEST_ID, '00000000', 'client-1', { ...s.deps, now: () => new Date(at) });
        expect(errorSpy.mock.calls.length).toBe(logs ? 1 : 0);
      }
    });

    it('keeps the refusal when the count fails', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const s = await setup();
      vi.mocked(s.codeFailureStore.countSince).mockRejectedValue(new Error('D1 down'));
      expect(await verifyCode(REQUEST_ID, '00000000', 'client-1', s.deps)).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('counting wrong codes failed'));
    });
  });
});
