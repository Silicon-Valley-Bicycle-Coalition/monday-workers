export interface SiteConfig {
  origin: string;
  pages: string[];
  sitemap: boolean;
  maxPages: number;
  fetchTimeoutMs: number;
  shellPath: string;
  placeholderId: string;
  staleAfterDays: number;
  timezone: string;
  firstPartyHosts: string[];
}

export interface Vendor {
  id: string;
  name: string;
  kind: 'tracking' | 'service';
  purpose: string;
  match: string[];
  idPatterns: string[];
  signals?: string[];
  alwaysPresent?: boolean;
  optOut: string | null;
  optOutUrl: string | null;
  policyUrl: string | null;
}

/** One third-party URL (host + path, no query) and the site paths it was seen on. */
export interface Resource {
  host: string;
  path: string;
  pages: string[];
}

/** A tag ID (e.g. G-XXXX) matched by a vendor's idPatterns, and where it was seen. */
export interface TagId {
  vendorId: string;
  value: string;
  pages: string[];
}

/** What one scan saw. Stored whole in KV as `report:latest`. */
export interface ScanReport {
  scannedAt: string;
  origin: string;
  pages: string[];
  failedPages: string[];
  resources: Resource[];
  ids: TagId[];
  /** Vendors seen only through a `signals` pattern, and where. */
  signals: { vendorId: string; pages: string[] }[];
}

export interface VendorRow {
  vendor: Vendor;
  /** Site paths it was seen on; null means "every page" (seen on all scanned pages, or alwaysPresent). */
  pages: string[] | null;
  ids: string[];
}

export interface UnknownRow {
  host: string;
  pages: string[];
}

export interface TrackerList {
  scannedAt: string;
  pageCount: number;
  tracking: VendorRow[];
  services: VendorRow[];
  unknown: UnknownRow[];
}
