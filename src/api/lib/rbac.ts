// ---------------------------------------------------------------------------
// RBAC — role-based permission checks built on the 0045_rbac.sql schema.
//
// The schema (roles / permissions / role_permissions) was migrated by P3.1.
// auth-middleware.ts already stamps `userRole` on the Hono context for every
// authenticated request.  This module is the second half: turn that role
// into a `(resource, action) -> allowed?` decision.
//
// Cache: per-role permission set is cached in KV (SESSION_CACHE binding) for
// 5 minutes.  Cache key = "rbac:perms:" + roleId.  Invalidate on role-perm
// edits (admin endpoint) by deleting the key.
//
// Fallback: if a role doesn't yet exist in the new tables (legacy users
// still on users.role TEXT), allow the request iff the legacy `role` matches
// the conservative default in LEGACY_ROLE_DEFAULTS below — this keeps the
// dashboard working during the rollout.  Once every user has a roleId, the
// legacy fallback can be deleted.
//
// Usage in a Hono route handler:
//   import { requirePermission } from "../lib/rbac";
import { permissionsForRole, dashboardTabsForRole, dashboardReadsForRole } from "./role-policy";
//   app.post("/", async (c) => {
//     const denied = await requirePermission(c, "sales-orders", "create");
//     if (denied) return denied;       // 403 response, abort handler
//     // ...normal logic...
//   });
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { getUserOverride } from "./user-permissions";
import { READ_ONLY_KIND_ROLES, READ_ONLY_NEVER_READS } from "./read-gates";

const PERM_CACHE_TTL_S = 300;
// In-isolate memo for role→permission sets (perf audit 2026-07-31). 5s TTL,
// far fresher than the KV cache above; fronts it to remove the per-request KV
// read. Keyed by role text (low cardinality).
const PERM_MEMO_TTL_MS = 5000;
const _permMemo = new Map<string, { set: Set<string>; expMs: number }>();

// Role-name → set of "resource:action" tuples.  Loaded lazily per role and
// cached in KV.  Empty Set means the role has no granted permissions
// (treated as deny-all).
type PermSet = Set<string>;

function permKey(role: string): string {
  return `rbac:perms:${role}`;
}

/**
 * Conservative permission set for legacy users that haven't been migrated
 * to the new roleId column yet.  Maps the old `users.role` TEXT enum to a
 * minimal allow-list so the app keeps working.  Anything not in this map
 * gets the same treatment as a fully-migrated role with zero permissions
 * (deny-all by design — surface the gap loudly).
 */
const LEGACY_ROLE_DEFAULTS: Record<string, string[]> = {
  // Super admin keeps wildcard ✱:✱ — the wildcard handler below short-circuits
  // any check.
  SUPER_ADMIN: ["*:*"],
  ADMIN: ["*:*"],
  // Read-only legacy users: every resource on action=read.
  READ_ONLY: ["*:read"],
  // Empty fallback — fully-typed roles below override per resource.
  USER: [],
};

async function loadRolePermissions(
  db: D1Database,
  role: string,
): Promise<PermSet> {
  // role here is the user.role TEXT (uppercase like "FINANCE").  The 0045
  // schema seeds roles.name with the same uppercase — join through.
  //
  // Defensive try/catch (2026-04-26 prod 500 dogfood report): if any of the
  // RBAC tables (roles / role_permissions / permissions) are missing or the
  // JOIN throws for any reason, fall through to the legacy default for the
  // role text rather than letting a 500 escape to the user. The same role
  // text is what auth-middleware already stamps on the context from the
  // legacy users.role TEXT column, so this keeps the dashboard working
  // until ops re-applies migrations.
  // A role whose policy is written in CODE never touches the table.
  //
  // Owner 2026-08-04: "我全部不要用这种正常的渠道，我要用 backend 直接写出来的."
  // The gate below is unchanged — this only decides where the permission set
  // comes from. It short-circuits BEFORE the query so the two can never
  // disagree: a stale `role_permissions` row for a code-defined role is simply
  // never read, rather than quietly widening or narrowing what the code says.
  const coded = permissionsForRole(role);
  if (coded) return coded;

  let rows: { results?: { resource: string; action: string }[] } = {};
  try {
    rows = await db
      .prepare(
        `SELECT p.resource AS resource, p.action AS action
           FROM role_permissions rp
           JOIN roles r       ON r.id  = rp.roleId
           JOIN permissions p ON p.id  = rp.permissionId
          WHERE r.name = ?`,
      )
      .bind(role)
      .all<{ resource: string; action: string }>();
  } catch (err) {
    console.warn(
      `[rbac] role_permissions JOIN failed for role=${role} — denying this request. err=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    // Fail CLOSED, and keep the failure out of the cache. Returning a set here
    // would let getRolePermissions write it to KV for PERM_CACHE_TTL_S, so one
    // transient DB error would become five minutes of wrong answers. Rethrowing
    // costs exactly one request: requirePermission / hasPermission catch it and
    // deny. RBAC audit 2026-09-11 — this used to fall through to `*:read`.
    throw err;
  }

  const set: PermSet = new Set();
  for (const r of rows.results ?? []) {
    set.add(`${r.resource}:${r.action}`);
  }
  // No rows AND a known legacy fallback → seed the legacy defaults so the
  // user keeps working.  Logged at the end so ops can spot un-migrated roles.
  if (set.size === 0 && LEGACY_ROLE_DEFAULTS[role]) {
    for (const t of LEGACY_ROLE_DEFAULTS[role]) set.add(t);
    console.warn(
      `[rbac] role=${role} had 0 grants in role_permissions — seeded ${set.size} legacy defaults. Migrate user to new roleId.`,
    );
  }
  // No rows and no legacy default — the role holds nothing, so it is denied
  // everything. This used to grant `*:read` "so the user doesn't get stuck on a
  // blank dashboard", which made any unrecognised role text a read-the-whole-ERP
  // account and let every gate be walked around (RBAC audit 2026-09-11).
  // /me/permissions already returns [] for this case, so the menu and the gate
  // now agree. Fix a missing role by seeding its grants, not by widening this.
  if (set.size === 0) {
    console.warn(
      `[rbac] role=${role} has no grants and no legacy default — denying everything. Seed role_permissions for it.`,
    );
  }
  return set;
}

/** Get the permission set for a role, caching in KV. */
export async function getRolePermissions(
  c: Context<Env>,
  role: string,
): Promise<PermSet> {
  const kv = c.env.SESSION_CACHE;
  const key = permKey(role);

  // In-isolate memo (5s) in FRONT of the KV permission cache — removes the KV
  // read on the hot path. Roles are low-cardinality (~10), so this Map stays
  // tiny. TTL 5s is far fresher than the KV cache's own PERM_CACHE_TTL_S, and
  // not refreshed on a hit → staleness hard-capped at 5s (perf audit
  // 2026-07-31). A returned Set is CLONED so callers can't mutate the cache.
  const nowMemo = Date.now();
  const memoHit = _permMemo.get(role);
  if (memoHit && memoHit.expMs > nowMemo) return new Set(memoHit.set);

  if (kv) {
    const cached = await kv.get(key, { type: "json" });
    if (Array.isArray(cached)) {
      const set = new Set(cached as string[]);
      _permMemo.set(role, { set, expMs: nowMemo + PERM_MEMO_TTL_MS });
      return new Set(set);
    }
  }

  const set = await loadRolePermissions(c.var.DB, role);

  if (kv) {
    c.executionCtx.waitUntil(
      kv.put(key, JSON.stringify([...set]), { expirationTtl: PERM_CACHE_TTL_S }),
    );
  }
  _permMemo.set(role, { set: new Set(set), expMs: nowMemo + PERM_MEMO_TTL_MS });
  return set;
}

/**
 * The set the gate checks: the account's own list when a Super Admin has
 * edited it (user-permissions.ts), otherwise its role's. Throws on a lookup
 * failure; both callers catch and fail closed.
 */
async function getEffectivePermissions(c: Context<Env>, role: string): Promise<PermSet> {
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId");
  if (userId) {
    const own = await getUserOverride(c, userId);
    if (own) return own;
  }
  return getRolePermissions(c, role);
}

/** Wildcard match — allow `*:*`, `*:action`, `resource:*` and the exact match. */
function permitted(set: PermSet, resource: string, action: string): boolean {
  return (
    set.has(`${resource}:${action}`) ||
    set.has(`${resource}:*`) ||
    set.has(`*:${action}`) ||
    set.has(`*:*`)
  );
}

/**
 * Authorise a Hono request against the (resource, action) tuple.  Returns
 * `null` when the call is allowed, or a 403 Response the caller should
 * `return` immediately.  Falls back to deny when context has no userRole.
 *
 * Example:
 *   const denied = await requirePermission(c, "sales-orders", "create");
 *   if (denied) return denied;
 */
export async function requirePermission(
  c: Context<Env>,
  resource: string,
  action: string,
): Promise<Response | null> {
  // userRole is stamped by auth-middleware via c.set('userRole', ...). Read
  // through the get() escape hatch since worker.ts's typed Variables map
  // doesn't enumerate the auth-middleware-injected keys.
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  // SUPER_ADMIN and ADMIN are unconditionally all-powerful (LEGACY_ROLE_DEFAULTS
  // grants BOTH "*:*", and the comment there promises the wildcard "short-circuits
  // any check"). But in prod the role_permissions table enumerates EXPLICIT grants
  // per role, so any resource never seeded as a permission (mail-center before
  // this, supplier-materials now) 403'd the owner/admin even though these top roles
  // must bypass everything (owner 2026-06-18: couldn't delete a SKU mapping — and
  // ADMIN must be able to too). Short-circuit so neither is ever blocked by a
  // missing seed. Lower roles still flow through the table below.
  if (role === "SUPER_ADMIN" || role === "ADMIN") return null;
  // Defensive try/catch (2026-04-26 prod 500 dogfood report): if the
  // permission lookup throws (KV blip, DB transient, schema drift), answer
  // with a 403 rather than letting a 500 escape. SUPER_ADMIN / ADMIN never
  // reach this (short-circuited above); an explicit legacy role such as
  // READ_ONLY keeps its listed default; every other role gets NOTHING.
  //
  // Until the RBAC audit of 2026-09-11 the default here was ["*:read"], so a
  // single transient DB error turned any account into a read-everything
  // account — the exact opposite of what the gates were added to prevent.
  // hasPermission() below already failed closed; this now matches it. The
  // cost of a blip is one refused request, logged so ops can root-cause it.
  let set: PermSet;
  try {
    set = await getEffectivePermissions(c, role);
  } catch (err) {
    console.warn(
      `[rbac] permission lookup threw for role=${role} resource=${resource} action=${action} — denying unless the role has a legacy default. err=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    set = new Set(LEGACY_ROLE_DEFAULTS[role] ?? []);
  }
  if (!allows(role, set, resource, action)) {
    return c.json(
      {
        success: false,
        error: "Forbidden",
        // Loud body so the frontend can surface the missing permission to
        // ops without parsing console logs.
        missingPermission: `${resource}:${action}`,
        role,
      },
      403,
    );
  }
  return null;
}

/**
 * Hard SUPER_ADMIN-only gate (owner 2026-06-12). Independent of the
 * permission set: even an ADMIN with a `*:*` grant is rejected. Used to
 * fence USER-ACCOUNT management (create / disable / delete / role-change /
 * reset-password / invite) so a regular Admin can run the business but
 * cannot disable or delete other people's accounts — "otherwise anyone
 * could just disable my account". Returns null when allowed, else a 403.
 */
/**
 * Boolean form of requirePermission — "may they, yes or no".
 *
 * `requirePermission` answers by returning a 403 to send, which is right for a
 * whole endpoint but wrong for a FIELD. Selling price and revenue travel inside
 * payloads their readers are otherwise entitled to: R&D may read the product
 * catalogue but not what it sells for, HR may read the labour report but not
 * the revenue beside it (owner 2026-08-05). Refusing the whole response would
 * take the page away; this lets the route drop the column instead.
 */
export async function hasPermission(
  c: Context<Env>,
  resource: string,
  action: string,
): Promise<boolean> {
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) return false;
  if (role === "SUPER_ADMIN" || role === "ADMIN") return true;
  let set: PermSet;
  try {
    set = await getEffectivePermissions(c, role);
  } catch {
    // Fail CLOSED for a field check. A transient failure hiding a price column
    // is a cosmetic problem; showing one is the thing being prevented.
    return false;
  }
  return allows(role, set, resource, action);
}

/**
 * The one permission test behind requirePermission and hasPermission. A READ
 * goes through readGranted (HK-04 review): a resource in READ_ONLY_NEVER_READS
 * is never read by a READ_ONLY-kind account and needs an explicit grant from
 * anyone else, whatever wildcard or seeded row the set holds. Every other
 * action: the normal wildcard match.
 */
function allows(role: string, set: PermSet, resource: string, action: string): boolean {
  if (action === "read") return readGranted(role, set, resource);
  return permitted(set, resource, action);
}

export function requireSuperAdmin(c: Context<Env>): Response | null {
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  if (role !== "SUPER_ADMIN") {
    return c.json(
      {
        success: false,
        error: "Only a Super Admin can manage user accounts.",
        role,
      },
      403,
    );
  }
  return null;
}

/**
 * Gate an action to the finance desk (owner 2026-08-05, on voiding a purchase
 * invoice: 「权限放在 finance 和 super admin」).
 *
 * A resource permission is the wrong tool here: several roles hold
 * `purchase-invoices:*` because they RAISE invoices — voiding one reverses a
 * posted ledger entry, which is a finance decision, not a procurement one.
 * ADMIN rides along with SUPER_ADMIN exactly as it does everywhere else in
 * this file.
 */
export function requireFinance(c: Context<Env>): Response | null {
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  if (role !== "FINANCE" && role !== "SUPER_ADMIN" && role !== "ADMIN") {
    return c.json(
      { success: false, error: "Only Finance or a Super Admin can void a posted document.", role },
      403,
    );
  }
  return null;
}

/**
 * Gate an action to an administrator (PRD T-013 R4, 2026-09-17).
 *
 * The data-repair endpoints under import-completion/* write job-card
 * completion in bulk with no sequence check — they are the way OUT when the
 * lock refuses history that really happened. That is fine for an admin
 * repairing data and not fine as a side door for anyone who can tick the
 * schedule grid, which is exactly who held `production-orders:update`.
 * ADMIN rides along with SUPER_ADMIN as everywhere else in this file.
 */
export function requireAdmin(c: Context<Env>): Response | null {
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  if (role !== "SUPER_ADMIN" && role !== "ADMIN") {
    return c.json(
      { success: false, error: "Only an Admin can run a data-repair endpoint.", role },
      403,
    );
  }
  return null;
}

/**
 * Invalidate the cached permission set for a role.  Call after admin edits
 * role_permissions for that role so the change is visible within seconds
 * instead of waiting out the 5-minute TTL.
 */
export async function invalidateRolePermissions(
  kv: KVNamespace | undefined,
  role: string,
): Promise<void> {
  if (!kv || !role) return;
  await kv.delete(permKey(role));
}

/**
 * The feed sections the caller's dashboard tab map lets it read, or null when
 * its role is not tab-restricted (see DASHBOARD_TABS_BY_ROLE in role-policy.ts).
 */
export function dashboardReadsFor(c: Context<Env>): Set<string> | null {
  const role = (c as unknown as { get: (k: string) => string | undefined }).get("userRole");
  return dashboardReadsForRole(role ?? "");
}

/**
 * requirePermission(resource, "read"), except that a role whose dashboard tab
 * map includes `tab` may read this endpoint because that tab draws on it.
 * For small aggregate reads a dashboard card needs; never for a write.
 */
export async function requireReadOrDashboardTab(
  c: Context<Env>,
  resource: string,
  tab: string,
): Promise<Response | null> {
  const role = (c as unknown as { get: (k: string) => string | undefined }).get("userRole");
  if (dashboardTabsForRole(role ?? "")?.includes(tab)) return null;
  return requirePermission(c, resource, "read");
}

/** Resolve the caller's role + permission set once; null role → 401. */
async function readContext(
  c: Context<Env>,
  label: string,
): Promise<{ role: string; set: PermSet } | { role: null }> {
  const role = (
    c as unknown as { get: (k: string) => string | undefined }
  ).get("userRole")?.toUpperCase();
  if (!role) return { role: null };
  if (role === "SUPER_ADMIN" || role === "ADMIN") return { role, set: new Set(["*:*"]) };
  try {
    return { role, set: await getEffectivePermissions(c, role) };
  } catch (err) {
    console.warn(
      `[rbac] permission lookup threw for role=${role} ${label} — denying unless the role has a legacy default. err=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { role, set: new Set(LEGACY_ROLE_DEFAULTS[role] ?? []) };
  }
}

/**
 * Does `set` grant read on `resource` for `role`? A resource in
 * READ_ONLY_NEVER_READS (read-gates.ts, HK-04 review M2) is never read by a
 * READ_ONLY-kind account and needs an explicit grant from anyone else — a
 * blanket `*:read` does not count. Everything else: the normal wildcard match.
 */
/**
 * A READ_ONLY-kind account: a role text in READ_ONLY_KIND_ROLES, or any role
 * whose only reach is a blanket `*:read` (what role_read_only / STAFF / an
 * unknown role resolve to).
 */
function isReadOnlyKind(role: string, set: PermSet): boolean {
  if (role === "SUPER_ADMIN" || role === "ADMIN") return false;
  return READ_ONLY_KIND_ROLES.has(role) || (set.has("*:read") && !set.has("*:*"));
}

function readGranted(role: string, set: PermSet, resource: string): boolean {
  if (role === "SUPER_ADMIN" || role === "ADMIN") return true;
  if (READ_ONLY_NEVER_READS.has(resource)) {
    if (isReadOnlyKind(role, set)) return false;
    return set.has(`${resource}:read`) || set.has(`${resource}:*`) || set.has("*:*");
  }
  return permitted(set, resource, "read");
}

/**
 * Read gate for an endpoint that several modules' screens draw on (HK-04,
 * security audit 2026-12-15). Allowed when the caller holds `read` on ANY of
 * `resources` — the endpoint's own resource first, then the modules whose
 * pages fetch it (a purchase invoice is read from Procurement, Accounting and
 * Supplier Payments alike). Everyone else gets the same 403 as
 * requirePermission, naming the endpoint's own resource. Same fail-closed
 * rules: no role → 401, SUPER_ADMIN / ADMIN pass, a lookup failure falls back
 * to the role's legacy default only.
 */
export async function requireAnyRead(
  c: Context<Env>,
  resources: readonly string[],
): Promise<Response | null> {
  const ctx = await readContext(c, `anyOf=${resources.join(",")}`);
  if (ctx.role === null) {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  const { role, set } = ctx;
  if (role === "SUPER_ADMIN" || role === "ADMIN") return null;
  // The endpoint's own resource is one a READ_ONLY-kind account never reads.
  const own = resources[0];
  const refusedOutright = isReadOnlyKind(role, set) && READ_ONLY_NEVER_READS.has(own);
  if (!refusedOutright && resources.some((r) => readGranted(role, set, r))) return null;
  return c.json(
    {
      success: false,
      error: "Forbidden",
      missingPermission: `${own}:read`,
      role,
    },
    403,
  );
}

/** Boolean form of requireAnyRead — for dropping a FIELD, not the response. */
export async function hasAnyRead(
  c: Context<Env>,
  resources: readonly string[],
): Promise<boolean> {
  const ctx = await readContext(c, `anyOf=${resources.join(",")}`);
  if (ctx.role === null) return false;
  return resources.some((r) => readGranted(ctx.role as string, ctx.set, r));
}

/**
 * Strict field gate for the most sensitive fields (bank accounts — HK-04
 * review M2): never a READ_ONLY-kind account, and only an EXPLICIT grant on
 * one of `resources` (a blanket `*:read` does not count).
 */
export async function hasAnyGrant(
  c: Context<Env>,
  resources: readonly string[],
): Promise<boolean> {
  const ctx = await readContext(c, `grant=${resources.join(",")}`);
  if (ctx.role === null) return false;
  const { role, set } = ctx;
  if (role === "SUPER_ADMIN" || role === "ADMIN") return true;
  if (isReadOnlyKind(role, set)) return false;
  return resources.some(
    (r) => set.has(`${r}:read`) || set.has(`${r}:*`) || set.has("*:*"),
  );
}
