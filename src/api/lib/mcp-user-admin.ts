// ---------------------------------------------------------------------------
// mcp-user-admin.ts — user management through the AI connector (owner
// 2026-12-15: "every function, 100%, including inviting users"). Invite,
// resend, create, edit and per-account permissions are high tier (the in-app
// Approve). Passwords, 2FA, sessions, impersonation, reset-password,
// accept-invite, role-level permissions and every delete stay never.
//
// The rule here: a change may never give anyone more access than the person
// approving it holds — a role above their own, or a permission they lack —
// checked at propose and again just before the write. And the person sees what
// changes: the invite's address and role, and every permission added / removed.
// Pure apart from deps.can / deps.read; tests/mcp-user-admin.test.mjs.
// ---------------------------------------------------------------------------
import { codeWords } from "./mcp-words";
import { permissionsForRole } from "./role-policy";
import { catalog as permissionCatalog } from "../routes/user-permissions";

type Obj = Record<string, unknown>;
type RouteLike = { method: string; path: string };
export type GrantDeps = { role: string; can: (resource: string, action: string) => Promise<boolean> };

const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const FULL_ACCESS = new Set(["SUPER_ADMIN", "ADMIN"]);
const ROLE_ROUTES = new Set(["POST /api/users", "POST /api/users/invite", "PUT /api/users/:id"]);
export const PERMISSIONS_ROUTE = "PUT /api/user-permissions/:userId";
const key = (r: RouteLike) => `${r.method} ${r.path}`;

/** "res:action" strings, wildcards ("*:*", "res:*", "*:read") expanded against the permission catalog. */
export function expandPermissions(list: Iterable<unknown>): Set<string> {
  const cat = permissionCatalog();
  const out = new Set<string>();
  for (const p of list) {
    const [res, act] = String(p).split(":");
    for (const e of cat) {
      if (res !== "*" && res !== e.resource) continue;
      for (const a of e.actions) if (act === "*" || act === a) out.add(`${e.resource}:${a}`);
    }
    if (res !== "*" && act !== "*" && act !== undefined) out.add(`${res}:${act}`);
  }
  return out;
}

/** Entries that are not "resource:action" (e.g. a bare "*"): an error, never an empty set. */
export function malformedPermissions(list: Iterable<unknown>): string[] {
  return [...list].map((p) => String(p)).filter((p) => !/^[\w*.-]+:[\w*.-]+$/.test(p));
}

/** The role a create / invite gives (the routes default to STAFF), or the new role of an edit; null = no role in the call. */
export function roleGranted(route: RouteLike, body: unknown): string | null {
  if (!ROLE_ROUTES.has(key(route)) || !isPlain(body)) return null;
  if (typeof body.role === "string" && body.role.trim()) return body.role.trim().toUpperCase();
  return route.method === "POST" ? "STAFF" : null;
}

/** Permissions the call adds / removes (PUT /api/user-permissions/:userId), against what the account has now. */
export function permissionDiff(current: unknown, body: unknown): { added: string[]; removed: string[] } {
  const now = expandPermissions(Array.isArray(current) ? current : []);
  const next = expandPermissions(isPlain(body) && Array.isArray(body.permissions) ? body.permissions : []);
  return { added: [...next].filter((p) => !now.has(p)).sort(), removed: [...now].filter((p) => !next.has(p)).sort() };
}

async function lacking(deps: GrantDeps, perms: Iterable<string>): Promise<string[]> {
  const out: string[] = [];
  for (const p of perms) {
    const [res, act] = p.split(":");
    if (!(await deps.can(res, act))) out.push(p);
  }
  return out;
}

const listed = (xs: string[]) => `${xs.slice(0, 12).join(", ")}${xs.length > 12 ? ` and ${xs.length - 12} more` : ""}`;

/**
 * null = the call gives no one more access than the approving person holds.
 * `current` = the record read before the change (the account's permissions for the permissions route).
 */
export async function accessGrantError(deps: GrantDeps, route: RouteLike, body: unknown, current: Obj | null): Promise<string | null> {
  const me = (deps.role || "").toUpperCase();
  const role = roleGranted(route, body);
  if (role) {
    if (role === "SUPER_ADMIN" && me !== "SUPER_ADMIN") return "Only a Super Admin can make someone a Super Admin — that is more access than you hold.";
    if (role === "ADMIN" && !FULL_ACCESS.has(me)) return "Only an Admin or Super Admin can make someone an Admin — that is more access than you hold.";
    if (!FULL_ACCESS.has(me)) {
      const perms = permissionsForRole(role);
      if (!perms) return `The AI connector cannot compare the role ${codeWords(role)} with your own access. Set it in Hookka yourself.`;
      const miss = await lacking(deps, expandPermissions(perms));
      if (miss.length) return `The role ${role} holds access you do not (${listed(miss)}) — you can't give it.`;
    }
  }
  if (key(route) === PERMISSIONS_ROUTE) {
    if (!current || !Array.isArray(current.permissions)) return "This account's permissions could not be read just now, so nothing was prepared. Try again, or change them in Hookka under Settings, User Management.";
    const sent = isPlain(body) && Array.isArray(body.permissions) ? body.permissions : null;
    if (!sent) return `"permissions" must be the account's whole list of "resource:action" entries.`;
    const badSent = malformedPermissions(sent);
    if (badSent.length) return `${listed(badSent)} is not a permission ("resource:action") — the AI connector cannot tell what it would give.`;
    const badNow = malformedPermissions(current.permissions);
    if (badNow.length) return "One of this account's permissions is stored in a way the AI cannot check. Change them in Hookka under Settings, User Management.";
    const { added } = permissionDiff(current.permissions, body);
    if (!FULL_ACCESS.has(me)) {
      const miss = await lacking(deps, added);
      if (miss.length) return `This would give ${listed(miss)}, which you do not hold yourself — you can't give access you don't have.`;
    }
  }
  return null;
}

/** What the person must see before approving: the invite's address and role, every permission added / removed. */
export function userAdminNotes(route: RouteLike, body: unknown, current: Obj | null): string[] {
  const b = isPlain(body) ? body : {};
  const email = typeof b.email === "string" ? b.email.trim() : "";
  const role = roleGranted(route, body);
  switch (key(route)) {
    case "POST /api/users/invite":
      return [`Sends an invite email to ${email || "(no address)"} with the role ${role}. The link lets them choose their own password.`];
    case "POST /api/users":
      return [`Creates the account ${email || "(no address)"} with the role ${role}. No password is set: ${email || "they"} will be emailed a link to set their own.`];
    case "PUT /api/users/:id":
      return role && isPlain(current) && String(current.role ?? "").toUpperCase() !== role ? [`Role: ${String(current.role ?? "(none)")} -> ${role}.`] : [];
    case PERMISSIONS_ROUTE: {
      const { added, removed } = permissionDiff(isPlain(current) ? current.permissions : [], body);
      return [`Adds: ${added.length ? added.join(", ") : "nothing"}`, `Removes: ${removed.length ? removed.join(", ") : "nothing"}`];
    }
    default:
      return [];
  }
}
