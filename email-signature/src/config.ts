// Validates a config/*.json at startup so a typo fails the first request, not a silent
// misconfiguration. An empty aud is allowed (the Access apps may not exist yet) and matches
// nothing, so the Worker serves nothing until both are set.

export interface SignatureConfig {
  access: { teamDomain: string; staffAud: string; adminAud: string; allowedEmailDomain: string };
  // Where the signature's images are served from; always ends in "/".
  imageBaseUrl: string;
  // Sandbox only: the Worker streams IMAGES objects at /images/<key>. Production serves them from
  // images.bikesiliconvalley.org instead.
  serveImages: boolean;
}

type Json = Record<string, unknown>;

function obj(raw: unknown, path: string): Json {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config: ${path} must be an object`);
  return raw as Json;
}

function str(o: Json, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new Error(`config: ${path}.${key} must be a non-empty string`);
  return v;
}

function aud(o: Json, key: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new Error(`config: access.${key} must be a string ("" until the Access app exists)`);
  return v;
}

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
// The team domain is where Access signing keys are fetched from, so it must be Cloudflare's.
const ACCESS_TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\/?$/;

export function validateConfig(raw: unknown): SignatureConfig {
  const root = obj(raw, 'config');
  const access = obj(root.access, 'access');
  const teamDomain = access.teamDomain;
  if (typeof teamDomain !== 'string' || (teamDomain !== '' && !ACCESS_TEAM_DOMAIN.test(teamDomain))) {
    throw new Error('config: access.teamDomain must be https://<team>.cloudflareaccess.com');
  }
  const allowedEmailDomain = str(access, 'allowedEmailDomain', 'access');
  if (!DOMAIN.test(allowedEmailDomain)) throw new Error('config: access.allowedEmailDomain must be a lowercase domain, without @');
  const imageBaseUrl = str(root, 'imageBaseUrl', 'config');
  if (!imageBaseUrl.startsWith('https://') || !imageBaseUrl.endsWith('/')) throw new Error('config: imageBaseUrl must start with https:// and end with /');
  if (typeof root.serveImages !== 'boolean') throw new Error('config: serveImages must be true or false');
  const staffAud = aud(access, 'staffAud');
  const adminAud = aud(access, 'adminAud');
  // One audience for both would let a staff token pass the admin check.
  if (staffAud !== '' && staffAud === adminAud) throw new Error('config: access.staffAud and access.adminAud must differ');
  return {
    access: { teamDomain, staffAud, adminAud, allowedEmailDomain },
    imageBaseUrl,
    serveImages: root.serveImages,
  };
}
