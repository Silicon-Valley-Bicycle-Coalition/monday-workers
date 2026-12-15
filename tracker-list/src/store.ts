import type { ScanReport } from './types';

export const REPORT_KEY = 'report:latest';
const LOCK_KEY = 'scan:lock';
export const SHELL_KEY = 'shell:html';
const SHELL_SECONDS = 3600;
const LOCK_SECONDS = 300;

export async function readReport(kv: KVNamespace): Promise<ScanReport | null> {
  return kv.get<ScanReport>(REPORT_KEY, 'json');
}

export async function writeReport(kv: KVNamespace, report: ScanReport): Promise<void> {
  await kv.put(REPORT_KEY, JSON.stringify(report));
}

/** The Squarespace shell page's HTML, kept for an hour so each visit doesn't fetch it again. */
export async function readShell(kv: KVNamespace): Promise<string | null> {
  return kv.get(SHELL_KEY);
}

export async function writeShell(kv: KVNamespace, html: string): Promise<void> {
  await kv.put(SHELL_KEY, html, { expirationTtl: SHELL_SECONDS });
}

/**
 * A best-effort lock so a burst of visits to an empty or stale list starts one scan, not many.
 * KV is eventually consistent, so two scans can still overlap now and then; that only costs a
 * few extra page fetches.
 */
export async function takeScanLock(kv: KVNamespace, now: Date): Promise<boolean> {
  if (await kv.get(LOCK_KEY)) return false;
  await kv.put(LOCK_KEY, now.toISOString(), { expirationTtl: LOCK_SECONDS });
  return true;
}

export function isStale(report: ScanReport, now: Date, staleAfterDays: number): boolean {
  return now.getTime() - Date.parse(report.scannedAt) > staleAfterDays * 86_400_000;
}
