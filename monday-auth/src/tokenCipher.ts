// AES-256-GCM for the OAuth pair in oauth_tokens (GL#104), so that reading D1 alone doesn't yield a
// live Monday credential. The key is the TOKEN_ENC_KEY Worker secret.
//
// A stored value is `enc:v2:<base64 iv>:<base64 ciphertext>`. The environment, the app, the
// Monday user who consented and the column name are authenticated with it (`TokenBinding`), so a
// ciphertext copied into another app's row, another column, or a row whose `authorized_user_id`
// was edited fails to decrypt. That matters because the apps differ in what they may do: without
// it, someone who can write D1 but lacks the key could move the sync app's pair into the portal
// row.
//
// `enc:v1:` values bound only the column name. They still decrypt, so the rows written before v2
// keep working, and D1AppTokenStore.get() rewrites each as v2 the first time it reads it. Remove
// the v1 branch once no row starts with `enc:v1:`: while it is accepted, the move above still
// works for a v1 ciphertext.
//
// A value without either prefix is refused: the plaintext rows written before GL#104 were all gone
// by 2026-11-30, and accepting one would let someone who can write D1 plant a token.
const PREFIX = 'enc:v2:';
const LEGACY_PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;

export type TokenColumn = 'access_token' | 'refresh_token';

// Where a ciphertext belongs. Every field is plain data from the row or the Worker's config.
export interface TokenBinding {
  environment: string;
  app: string;
  authorizedUserId: string;
  column: TokenColumn;
}

// JSON of a fixed-order array, so no field's content can be mistaken for a separator.
function additionalData(b: TokenBinding): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(['v2', b.environment, b.app, b.authorizedUserId, b.column]));
}

// True for a value saved before v2, which get() should rewrite.
export function isLegacyCiphertext(stored: string): boolean {
  return stored.startsWith(LEGACY_PREFIX);
}

const KEY_HELP = 'TOKEN_ENC_KEY must be 32 bytes of base64 (`openssl rand -base64 32`)';

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export class TokenCipher {
  private constructor(private key: CryptoKey) {}

  // Throws on a missing or malformed key. Error messages here never carry a key or a token.
  static async load(secret: string | undefined): Promise<TokenCipher> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = fromBase64(secret ?? '');
    } catch {
      throw new Error(`monday-auth: ${KEY_HELP}`);
    }
    if (raw.length !== KEY_BYTES) throw new Error(`monday-auth: ${KEY_HELP}`);
    return new TokenCipher(await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
  }

  async encrypt(plaintext: string, binding: TokenBinding): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(binding) },
      this.key,
      new TextEncoder().encode(plaintext)
    );
    return `${PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(ciphertext))}`;
  }

  async decrypt(stored: string, binding: TokenBinding): Promise<string> {
    const { column } = binding;
    const legacy = isLegacyCiphertext(stored);
    if (!legacy && !stored.startsWith(PREFIX)) {
      throw new Error(`monday-auth: stored ${column} is not encrypted — re-run the consent flow`);
    }
    try {
      const [iv, ciphertext] = stored.slice(PREFIX.length).split(':');
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(iv!), additionalData: legacy ? new TextEncoder().encode(column) : additionalData(binding) },
        this.key,
        fromBase64(ciphertext!)
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      throw new Error(
        `monday-auth: could not decrypt ${column} — it was saved under another TOKEN_ENC_KEY, or for another app, user or environment. Restore the key, or re-run the consent flow`
      );
    }
  }
}
