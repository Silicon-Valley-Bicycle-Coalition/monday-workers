import { vendorFor } from './match';
import type { ScanReport, TrackerList, UnknownRow, Vendor, VendorRow } from './types';

/** Groups a scan's raw findings by known vendor; anything unmatched is "not yet reviewed". */
export function classify(report: ScanReport, vendors: Vendor[]): TrackerList {
  const pagesByVendor = new Map<string, Set<string>>();
  const idsByVendor = new Map<string, Set<string>>();
  const unknown = new Map<string, Set<string>>();
  const touch = (m: Map<string, Set<string>>, k: string) => m.get(k) ?? m.set(k, new Set()).get(k)!;

  for (const r of report.resources) {
    const v = vendorFor(vendors, r.host, r.path);
    const set = v ? touch(pagesByVendor, v.id) : touch(unknown, r.host);
    r.pages.forEach((p) => set.add(p));
  }
  for (const t of report.ids) {
    const pages = touch(pagesByVendor, t.vendorId);
    t.pages.forEach((p) => pages.add(p));
    touch(idsByVendor, t.vendorId).add(t.value);
  }

  for (const sig of report.signals ?? []) {
    const pages = touch(pagesByVendor, sig.vendorId);
    sig.pages.forEach((p) => pages.add(p));
  }

  const allPages = report.pages.length;
  const order = (pages: Set<string>) => report.pages.filter((p) => pages.has(p));
  const rows: VendorRow[] = [];
  for (const v of vendors) {
    const pages = pagesByVendor.get(v.id);
    if (!pages && !v.alwaysPresent) continue;
    const everyPage = v.alwaysPresent || (pages !== undefined && allPages > 0 && pages.size >= allPages);
    rows.push({ vendor: v, pages: everyPage ? null : order(pages!), ids: [...(idsByVendor.get(v.id) ?? [])].sort() });
  }

  const unknownRows: UnknownRow[] = [...unknown.entries()]
    .map(([host, pages]) => ({ host, pages: order(pages) }))
    .sort((a, b) => a.host.localeCompare(b.host));

  return {
    scannedAt: report.scannedAt,
    pageCount: allPages,
    tracking: rows.filter((r) => r.vendor.kind === 'tracking'),
    services: rows.filter((r) => r.vendor.kind === 'service'),
    unknown: unknownRows,
  };
}
