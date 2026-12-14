import type { Vendor } from './types';

/**
 * True when `host` + `path` falls under a `match` entry: a bare host matches itself and its
 * subdomains; host/prefix also needs the path to start with /prefix.
 */
export function matchesEntry(entry: string, host: string, path: string): boolean {
  const slash = entry.indexOf('/');
  const entryHost = (slash === -1 ? entry : entry.slice(0, slash)).toLowerCase();
  const entryPath = slash === -1 ? '' : entry.slice(slash);
  const h = host.toLowerCase();
  const hostOk = h === entryHost || h.endsWith(`.${entryHost}`);
  return hostOk && (entryPath === '' || path.startsWith(entryPath));
}

export function vendorFor(vendors: Vendor[], host: string, path: string): Vendor | undefined {
  return vendors.find((v) => v.match.some((e) => matchesEntry(e, host, path)));
}

export function isFirstParty(firstPartyHosts: string[], host: string): boolean {
  return firstPartyHosts.some((e) => matchesEntry(e, host, '/'));
}
