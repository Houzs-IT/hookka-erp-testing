// ---------------------------------------------------------------------------
// user-input.ts — the email and role of a new account / invite / role change,
// checked and normalised before they are written (#1764 follow-up).
//
//   • Email: trimmed and lower-cased (the login and every lookup compare
//     lower-case), and refused when it is not plain ASCII or uses a punycode
//     ("xn--") domain — a look-alike address (Cyrillic "а" for Latin "a")
//     would show the approver one address and create another.
//   • Role: trimmed and upper-cased, and only a role the ERP knows: a built-in
//     one, a role defined in code (role-policy.ts) or a row of the roles table.
//     An unknown role would otherwise be written as typed and hold nothing.
// ---------------------------------------------------------------------------
import { isCodeRole } from "./role-policy";

const PLAIN_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type Checked = { ok: true; value: string } | { ok: false; error: string };

export function normaliseEmail(raw: unknown): Checked {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "a valid email is required" };
  const e = raw.trim().toLowerCase();
  if (/[^\x21-\x7e]/.test(e)) return { ok: false, error: "The email has a character that is not plain ASCII (a look-alike letter or a space). Type the address in plain letters." };
  if (!PLAIN_EMAIL.test(e) || e.length > 254) return { ok: false, error: "a valid email is required" };
  if (e.split("@")[1].split(".").some((l) => l.startsWith("xn--"))) return { ok: false, error: "The email's domain is an international (punycode) name, which can look like another domain. Use the company's plain address." };
  return { ok: true, value: e };
}

/** Roles that exist without a roles-table row (rbac.ts LEGACY_ROLE_DEFAULTS + the default). */
export const BUILT_IN_ROLES = new Set(["SUPER_ADMIN", "ADMIN", "READ_ONLY", "USER", "STAFF"]);

type Db = { prepare(sql: string): { bind(...a: unknown[]): { first<T>(): Promise<T | null> } } };

export async function normaliseRole(db: Db, raw: unknown, fallback = "STAFF"): Promise<Checked> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: fallback };
  if (typeof raw !== "string") return { ok: false, error: "role must be text" };
  const r = raw.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(r)) return { ok: false, error: `"${raw.slice(0, 40)}" is not a role name.` };
  if (BUILT_IN_ROLES.has(r) || isCodeRole(r)) return { ok: true, value: r };
  const row = await db
    .prepare("SELECT name FROM roles WHERE UPPER(name) = ? LIMIT 1")
    .bind(r)
    .first<{ name: string }>()
    .catch(() => null);
  return row ? { ok: true, value: r } : { ok: false, error: `Unknown role "${r}". Pick one of the ERP's roles.` };
}

/** A write that lost a race on a UNIQUE email (two invites / creates at once). */
export function isUniqueViolation(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /unique|duplicate key|constraint failed/i.test(m);
}
