import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// Verifies the Cloudflare Access JWT (RS256 only, so a token can't pick a weaker algorithm) the edge adds to every request that passed Access. The
// Worker checks it again itself, so a route that bypasses the Access app (a misconfigured
// workers.dev or an extra route) still serves nothing. Returns null on any failure; the caller
// answers 403 and logs no identity.
export async function verifyAccess(
  request: Request,
  access: { teamDomain: string; aud: string; allowedEmailDomain: string },
  keys: JWTVerifyGetKey,
): Promise<{ email: string } | null> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  const teamDomain = trimTrailingSlashes(access.teamDomain);
  if (!token || !teamDomain || !access.aud) return null;
  try {
    // exp is required, not just checked when present: a token without one would never expire.
    const { payload } = await jwtVerify(token, keys, { issuer: teamDomain, audience: access.aud, algorithms: ['RS256'], requiredClaims: ['exp'] });
    const email = typeof payload.email === 'string' ? payload.email : '';
    if (!email.toLowerCase().endsWith('@' + access.allowedEmailDomain.toLowerCase())) return null;
    return { email };
  } catch {
    return null;
  }
}

// Drops trailing slashes from the configured team domain. A loop, not /\/+$/: that regex
// backtracks quadratically on a long run of slashes followed by another character (CodeQL).
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

// `wrangler dev` has no Access in front of it. The bypass needs ACCESS_DEV_BYPASS set to exactly
// "1" (only in the git-ignored .dev.vars) AND a localhost URL, so a stray var in a deployed env
// still fails, and "0" or "false" means off.
export function devBypassAllowed(request: Request, env: { ACCESS_DEV_BYPASS?: string }): boolean {
  if (env.ACCESS_DEV_BYPASS !== '1') return false;
  const { hostname } = new URL(request.url);
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

// One remote JWKS per team domain per isolate (sandbox and production may differ). jose caches
// and rotates the fetched keys itself.
const remoteKeys = new Map<string, JWTVerifyGetKey>();

export function remoteKeysFor(teamDomain: string): JWTVerifyGetKey {
  const base = trimTrailingSlashes(teamDomain);
  let keys = remoteKeys.get(base);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(base + '/cdn-cgi/access/certs'));
    remoteKeys.set(base, keys);
  }
  return keys;
}
