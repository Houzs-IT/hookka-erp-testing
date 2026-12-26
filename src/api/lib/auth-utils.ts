// ---------------------------------------------------------------------------
// Worker PINs. Stored with the method in password.ts (salted PBKDF2). Rows
// written earlier hold a plain SHA-256 hex, or the digits themselves; they
// still verify and are rewritten at the next good sign-in (pinNeedsUpgrade).
// ---------------------------------------------------------------------------
import { hashPassword, verifyPassword } from "./password";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** The older stored form. Kept to verify rows not yet rewritten. */
export async function hashPin(plain: string): Promise<string> {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(plain));
  return bytesToHex(new Uint8Array(digest));
}

/** The form every new or changed PIN is stored in. */
export const storedPin = (plain: string): Promise<string> => hashPassword(plain);

export const pinNeedsUpgrade = (stored: string): boolean => !stored.startsWith("pbkdf2-sha256$");

export async function pinMatches(plain: string, stored: string): Promise<boolean> {
  if (!pinNeedsUpgrade(stored)) return verifyPassword(plain, stored);
  if (/^[0-9a-f]{64}$/.test(stored)) return (await hashPin(plain)) === stored;
  return plain === stored;
}
