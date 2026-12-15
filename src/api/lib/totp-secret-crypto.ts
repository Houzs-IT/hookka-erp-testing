// ---------------------------------------------------------------------------
// totp-secret-crypto.ts — users.totp_secret encrypted at rest.
//
// Format:  v1:<iv base64url, 12 bytes>:<ciphertext+tag base64url>
// Cipher:  AES-256-GCM with the Worker secret TOTP_ENCRYPTION_KEY (base64 of
//          32 random bytes). The user id is the additional authenticated data,
//          so a ciphertext copied onto another user's row does not decrypt.
//
// Rules:
//   * WRITES always encrypt. No key → sealTotpSecret throws TotpKeyMissing and
//     the caller refuses the new enrolment (fail closed).
//   * READS accept both: a value without the v1: prefix is a legacy plaintext
//     secret and is returned as is. A v1: value that cannot be opened (no key,
//     wrong key, tampered) returns null — the code check then fails, closed.
//   * Existing rows are converted by POST /api/auth/totp/admin/encrypt-secrets
//     (Super Admin, idempotent, audited) — see auth-totp.ts.
// ---------------------------------------------------------------------------

export const TOTP_SECRET_PREFIX = "v1:";

export class TotpKeyMissing extends Error {
  constructor() {
    super("TOTP_ENCRYPTION_KEY is not set");
    this.name = "TotpKeyMissing";
  }
}

type KeyEnv = { TOTP_ENCRYPTION_KEY?: string } | undefined | null;

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64Decode(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    const norm = s.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const keyCache = new Map<string, CryptoKey>();

/** The AES key, or null when the secret is missing or not 32 bytes of base64. */
async function loadKey(env: KeyEnv): Promise<CryptoKey | null> {
  const raw = env?.TOTP_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const bytes = b64Decode(raw);
  if (!bytes || bytes.length !== 32) {
    console.warn("[totp-crypto] TOTP_ENCRYPTION_KEY is not 32 bytes of base64 — treated as missing");
    return null;
  }
  const cached = keyCache.get(raw);
  if (cached) return cached;
  const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  keyCache.set(raw, key);
  return key;
}

/** True when new secrets can be written (the key is present and valid). */
export async function totpEncryptionReady(env: KeyEnv): Promise<boolean> {
  return (await loadKey(env)) !== null;
}

export function isSealedTotpSecret(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith(TOTP_SECRET_PREFIX);
}

/** Encrypt a base32 TOTP secret for `userId`. Throws TotpKeyMissing without a key. */
export async function sealTotpSecret(env: KeyEnv, userId: string, secret: string): Promise<string> {
  const key = await loadKey(env);
  if (!key) throw new TotpKeyMissing();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(userId) },
    key,
    new TextEncoder().encode(secret),
  );
  return `${TOTP_SECRET_PREFIX}${b64urlEncode(iv)}:${b64urlEncode(new Uint8Array(ct))}`;
}

/**
 * The plaintext secret from a stored value: legacy plaintext as is, a v1:
 * value decrypted. null when absent or when a v1: value cannot be opened.
 */
export async function openTotpSecret(
  env: KeyEnv,
  userId: string,
  stored: string | null | undefined,
): Promise<string | null> {
  if (!stored) return null;
  if (!isSealedTotpSecret(stored)) return stored;
  const key = await loadKey(env);
  if (!key) {
    console.warn("[totp-crypto] encrypted TOTP secret but no TOTP_ENCRYPTION_KEY — refusing the code");
    return null;
  }
  const [, ivPart, ctPart] = stored.split(":");
  const iv = ivPart ? b64Decode(ivPart) : null;
  const ct = ctPart ? b64Decode(ctPart) : null;
  if (!iv || iv.length !== 12 || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(userId) },
      key,
      ct,
    );
    return new TextDecoder().decode(pt);
  } catch {
    console.warn("[totp-crypto] TOTP secret failed to decrypt (wrong key or tampered)");
    return null;
  }
}
