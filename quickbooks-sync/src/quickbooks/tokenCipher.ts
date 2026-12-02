// AES-256-GCM for the OAuth pair in qb_oauth_tokens (GL#68), so that reading D1 alone doesn't yield a
// live QuickBooks credential. The key is the QB_TOKEN_ENCRYPTION_KEY Worker secret.
//
// A stored value is `enc:v2:<base64 iv>:<base64 ciphertext>`. The environment, the QuickBooks
// company (realm id) and the column name are authenticated with it (`TokenBinding`), so a
// ciphertext copied into the other column, or a row whose `realm_id` was edited, fails to decrypt.
//
// Anything else is refused, plaintext included: accepting it would let someone who can write D1,
// but lacks the key, point the Worker at a QuickBooks company of their own. A pair is seeded
// already encrypted, by scripts/seed-token-sql.mjs (README "OAuth tokens"). No `enc:v1:` row
// (column name only) was ever stored: the sandbox table was empty when v2 landed and production
// was never deployed.
//
// Strip-only TypeScript (no parameter properties), so the seed script can import this file.
const PREFIX = 'enc:v2:';
const KEY_BYTES = 32;
const IV_BYTES = 12;

export type TokenColumn = 'access_token' | 'refresh_token';

// Where a ciphertext belongs. Every field is plain data from the row or the Worker's config.
export interface TokenBinding {
  environment: string;
  realmId: string;
  column: TokenColumn;
}

// JSON of a fixed-order array, so no field's content can be mistaken for a separator.
function additionalData(b: TokenBinding): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(['v2', b.environment, b.realmId, b.column]));
}

const KEY_HELP = 'QB_TOKEN_ENCRYPTION_KEY must be 32 bytes of base64 (`openssl rand -base64 32`)';

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export class TokenCipher {
  private key: CryptoKey;

  private constructor(key: CryptoKey) {
    this.key = key;
  }

  // Throws on a missing or malformed key. Error messages here never carry a key or a token.
  static async load(secret: string | undefined): Promise<TokenCipher> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = fromBase64(secret ?? '');
    } catch {
      throw new Error(`quickbooks oauth: ${KEY_HELP}`);
    }
    if (raw.length !== KEY_BYTES) throw new Error(`quickbooks oauth: ${KEY_HELP}`);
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
    if (!stored.startsWith(PREFIX)) {
      throw new Error(`quickbooks oauth: stored ${column} is not an ${PREFIX} value — re-seed the token pair with scripts/seed-token-sql.mjs (README "OAuth tokens")`);
    }
    try {
      const [iv, ciphertext] = stored.slice(PREFIX.length).split(':');
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(iv!), additionalData: additionalData(binding) },
        this.key,
        fromBase64(ciphertext!)
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      throw new Error(
        `quickbooks oauth: could not decrypt ${column} — it was saved under another QB_TOKEN_ENCRYPTION_KEY, or for another company or environment. Restore the key, or re-seed the token pair (README "OAuth tokens")`
      );
    }
  }
}
