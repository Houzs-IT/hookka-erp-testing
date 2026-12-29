// ---------------------------------------------------------------------------
// mcp-change.ts — AI Connector round 5 (owner 2026-12-13): every write route
// in the ERP usable through the connector, as the signed-in employee with
// exactly their permissions, only after they confirm, logged under their own
// account.
//
//   catalog   src/api/lib/mcp-write-catalog.json, generated from the source by
//             scripts/gen-mcp-write-catalog.mjs (+ mcp-write-overrides.json):
//             method, path, module, permission, body keys, the GET that shows
//             the record, tier (normal / high / never).
//   switches  main "Allow AI actions" → the module's switch → (high tier) the
//             module's HIGH switch. All default OFF.
//   propose   propose_change {method, path, body} or a named wrapper
//             (mcp-change-wrappers.ts) builds a ChangePayload: the request(s),
//             and per document the fields it changes with their value NOW
//             (read as the person — a record they cannot read cannot be
//             changed). Nothing is written.
//   confirm   confirm_action: switches again → the record unchanged since the
//             proposal → each request through the body fence → ONE armed
//             in-process call per request, as the person (the route checks its
//             own permission again) → read again → one audit row per document:
//             who, before, after, via ai-connector, confirmationId.
//   high      confirm_action does not write: the change waits for the
//             person's own Approve in Hookka (Settings › AI Connector, their
//             normal session, routes/mcp-admin.ts); the AI app cannot approve.
//   delete    never, whatever the catalog or a switch says (isDeleteRoute).
//
// Pure where it can be; I/O through ChangeDeps (tests/mcp-change.test.mjs).
// ---------------------------------------------------------------------------
import { type UploadSpec, uploadRequestError, uploadRoute } from "./mcp-attachments";
import catalog from "./mcp-write-catalog.json" with { type: "json" };
import { hasArray, linesDropError } from "./keep-lines";
import { listChanges } from "./mcp-list-diff";
import { accessGrantError, roleGranted, userAdminNotes } from "./mcp-user-admin";
import { bodyTypeError, DELETE_VALUE, type BodyType } from "./mcp-body-schema";
import { plainJobCard, plainLines } from "./mcp-job-card-plain";
import { alsoHappens } from "./mcp-also-happens";
import { oneLine } from "./mcp-safe-text";
import { actionHeadline, areaWords, companyName, fieldWords, ID_KEY, isRecordId, keyWords, nounOf, permissionWords, plainText, recordName, shortId, valueWords } from "./mcp-words";
import { parseDebtorCode } from "../../lib/debtor";

type Db = D1Database;
type Obj = Record<string, unknown>;

export type Tier = "normal" | "high" | "never";
/** The shape of a settings value (PUT /api/kv-config/<key>): a list can only grow — taking an item out is a delete. */
export type ValueShape = { type: "object" | "boolean" | "list"; item?: "ymd" | "text" | "object"; idField?: string };
export type CatalogRoute = {
  method: string;
  path: string;
  module: string;
  file: string;
  permissions: string[];
  bodyKeys: string[];
  readsBody: boolean;
  bodyPassedOn: boolean;
  beforePath: string | null;
  audit: string;
  tier: Tier;
  reason: string;
  /** What the action is, for people (kv-config keys, hand-reviewed routes). */
  label?: string;
  value?: ValueShape;
  /** A catalogued sub-route of this registered route (one settings key of PUT /api/kv-config/:key). */
  via?: string;
  /**
   * The generator found DELETE FROM / a soft delete in the handler or a helper it calls.
   * allowed = tables this route may clear, named with the reason in mcp-write-overrides.json
   * (allowDelete); unallowed = every other table — a delete unless the PUT / PATCH rewrites
   * them as its own lines (replacesOwnLines).
   */
  deletesRows?: { tables: string[]; soft: boolean; allowed?: string[]; unallowed?: string[]; softAllowed?: boolean; replacesOwnLines: boolean };
  /** Fields a call must send, never empty (absent / null / 0 / "" clears the stored value = a delete). */
  noClear?: string[];
  /** Tables the route may clear, and why (mcp-write-overrides.json). why "own lines" = it rewrites the lines of the record it is called on. */
  allowDelete?: { tables: string[]; why: string; soft?: boolean; ownLines?: OwnLinesSpec };
  /** List fields a call may shorten: an access change, not a deleted record (PUT /api/user-permissions/:userId); every entry taken away is listed for the person. */
  revokes?: { keys: string[]; why: string };
  /** The type of each body key, from the route's own validation (mcp-write-overrides.json body); a list = the only values allowed. */
  bodyTypes?: Record<string, BodyType>;
  /** Keys that name the record's SUBJECT, not the actor (a KPI rating's userId): allowed although they are identity keys elsewhere. */
  subjectKeys?: string[];
  /** The before-reader is a list: the record is the row whose fields equal these (":param" from the path). */
  beforePick?: Record<string, string>;
  /**
   * Where a body field's value is in the read-back, when it is not the field of the same name (2026-12-22): a path as
   * getPath reads it, ":param" from the path and "{key}" from the body filled in, e.g. "sources[accountCode={accountCode}].limitSen".
   */
  beforeFields?: Record<string, string>;
  /**
   * List fields that are one value the screen replaces whole, never a set of records (a sofa combo's size groups):
   * a change to them is shown before -> after and not checked for "dropped" entries (2026-12-22: regrouping the sizes
   * was refused as a delete).
   */
  valueLists?: string[];
  /** Allowed only while the record, read now, has one of these values: see beforeStateError. */
  onlyWhen?: OnlyWhenSpec;
  /**
   * A list the route MERGES into what is stored, never replaces (seat-height prices): the sent entries change or
   * add a cell and none can be dropped, so the list may be sent without a read-back, but only together with the
   * route's merge flag (mode: "merge") and with entries of the shape `item` (mergeListsError).
   */
  mergeLists?: Record<string, { mode: string; equals: string; item: Record<string, BodyType>; required: string[] }>;
  /**
   * A list the route only adds to or updates by key (INSERT ... ON CONFLICT DO UPDATE), with no flag to send: an
   * entry left out stays as it is. positive = a field that must be > 0 (the route deletes the entry on 0).
   */
  upsertLists?: Record<string, { item: Record<string, BodyType>; required: string[]; positive?: string }>;
};

/**
 * read = GET path (:param from the route); rows = where the list is in the
 * reply; pick = the record ({field: ":param"}); after = a numeric id pages a
 * newest-first list from id + 1 (query key); field / allow = the only values
 * (exact, case and type) the change may run on; anything else, a missing field
 * included, is refused with why.
 */
export type OnlyWhenSpec = { read: string; rows: string; pick: Record<string, string>; after?: string; field: string; allow: (string | number | boolean)[]; why: string };

/**
 * How to read the lines an "own lines" route rewrites (round 3 of the #1753
 * review): read = GET path (:param from the route, {key} from the body);
 * rows = where the list is in that reply (default data); pick = the one record
 * of a list reply ({field: ":param"}); sub = its lines field; body = the body
 * field that carries the lines; key = the fields that tell lines apart;
 * positive = a line the ERP skips unless Math.round(this field) > 0; upper =
 * key fields the route upper-cases before it stores them; rowKey = the same
 * fields' names on the lines read back, when they differ from the body's;
 * positiveAny = a line the ERP skips unless one of these is true or > 0;
 * omitKeeps = the route leaves the lines alone when the body does not carry
 * them (read from its handler), so an edit of other fields need not send them;
 * mayBeNone = the reply holds null when nothing is saved yet: no lines to keep.
 */
export type OwnLinesSpec = { read: string; rows?: string; pick?: Record<string, string>; sub?: string; body: string; key: string[]; positive?: string; upper?: string[]; rowKey?: string[]; positiveAny?: string[]; omitKeeps?: boolean; mayBeNone?: boolean };

// ── NO DELETE, EVER (owner 2026-12-15) ──────────────────────────────────────
// Applied here at run time, on top of the generated catalog, so neither a hand
// override, a stale JSON nor any switch can make a delete callable. Cancel /
// void (the record stays) is not a delete and keeps its tier.
// Keep in step with scripts/gen-mcp-write-catalog.mjs (tests/mcp-write-coverage.test.mjs checks).
const DELETE_WORD = /^(delete|remove|purge|destroy|erase|wipe|trash|discard|cleanup|prune|archive|dedupe|dedup|merge|clear|rebuild|revoke|scrap|hide)$/i;
const DELETE_PHRASE = /zero-?out/i;
export const NO_DELETE_REASON = "delete / remove: the AI connector never deletes anything (owner rule, no switch turns it on)";
export const ROWS_DELETE_REASON = "deletes rows (DELETE FROM / soft delete in the handler or a helper it calls): the AI connector never deletes anything";

/**
 * Routes whose path carries a delete word but that keep the record, read from
 * the handler (mcp-gaps 2026-12-16): revoking a worker penalty puts it back to
 * DRAFT (UPDATE, no row removed); scrapping a service-order return is a
 * stock write-off (rows added, none removed). Exact method + path only; the generator
 * holds the same list (tests/mcp-write-coverage.test.mjs checks).
 */
export const NOT_A_DELETE: readonly { method: string; re: RegExp; why: string }[] = [
  { method: "POST", re: /^\/api\/worker-penalties\/(?::id|[A-Za-z0-9._~-]{1,120})\/revoke$/, why: "un-approves the penalty: it goes back to DRAFT and every line is kept" },
  { method: "POST", re: /^\/api\/service-orders\/(?::id|[A-Za-z0-9._~-]{1,120})\/returns\/(?::rid|[A-Za-z0-9._~-]{1,120})\/scrap$/, why: "writes the returned unit off stock (a stock adjustment, a stock movement and a cost-ledger line are added): no row is removed" },
];

/** A DELETE, or a path with a delete word in a literal segment (or in a param's allowed values): never callable. */
export function isDeleteRoute(method: string, pattern: string): boolean {
  if (method.toUpperCase() === "DELETE") return true;
  if (NOT_A_DELETE.some((x) => x.method === method.toUpperCase() && x.re.test(pattern))) return false;
  const words = pattern
    .split("/")
    .filter(Boolean)
    .flatMap((seg) => (seg.startsWith(":") ? (/\{([^}]*)\}/.exec(seg)?.[1] ?? "").split("|") : [seg]))
    .flatMap((w) => w.split(/[-_.]/));
  return words.some((w) => DELETE_WORD.test(w)) || DELETE_PHRASE.test(pattern);
}

/** Body keys that delete through an edit route (e.g. PUT /api/customers/:id deletedHubIds). */
export const DELETE_KEY = /delet|remov|purge|destroy|archiv/i;
/** Sign-in secrets: never sent by the AI, at any depth (a user's password, a worker's PIN). */
export const SECRET_KEY = /^(password|passwd|newPassword|currentPassword|oldPassword|passwordHash|mustChangePassword|pin|pinCode|pinHash|newPin|otp|totp\w*|secret|apiKey|token|accessToken|refreshToken)$/i;
/** A file the AI built itself (pdfBase64 …): never carried — the ERP makes its own documents. */
export const FILE_KEY = /base64|dataUrl|dataUri/i;
/** Flags that hide a record — owner 2026-12-15: hiding / trashing counts as a delete. */
const HIDE_TRUE = /^(trashed|isTrashed|hidden|isHidden|archived|isArchived|deleted|isDeleted)$/i;
const ACTIVE_KEY = /^(isActive|active|is_active|enabled|isEnabled)$/;
/** Off, in every way a route reads it: false, 0, "", null, "0", "false", "no", "off" (customers.ts reads 0, suppliers.ts boolToInt reads "false"). */
export const isOffFlag = (v: unknown): boolean => v === false || v === 0 || v === null || v === "" || (typeof v === "string" && /^(0|false|no|off|n)$/i.test(v.trim()));
/** Modules where active:false takes the record off every list (a hide = a delete); elsewhere a deactivate is high tier. */
const HIDE_ON_DEACTIVATE = new Set(["customers", "suppliers", "rd-team-members", "qc-templates", "products", "raw-materials", "fabrics", "drivers"]);

/** Routes the connector may never call whatever the catalog says: itself, sign-in, the generic settings store. */
const HARD_NEVER: { re: RegExp; reason: string; method?: string }[] = [
  { re: /^\/api\/(mcp|mcp-admin|mcp-proactive)(\/|$)/, reason: "the AI connector's own settings and sign-in — the AI may never change its own access" },
  { re: /^\/api\/internal\/mcp/, reason: "the AI connector's own settings and sign-in — the AI may never change its own access" },
  { re: /^\/api\/(auth|worker-auth)(\/|$)/, reason: "sign-in, passwords and sessions" },
  { re: /(password|2fa|totp|login|logout|impersonat)/i, reason: "sign-in, passwords and sessions" },
  { re: /(^|\/|-)pin(\/|-|$)/i, reason: "sign-in, passwords and sessions" },
  { re: /^\/api\/kv-config\/(:key$|mcp)/, reason: "the generic settings store also holds the AI connector's own switches" },
  { re: /^\/api\/import(\/|$)/, reason: "data import / repair script (bulk rewrites and deletes rows): run it in the ERP" },
  // Role-level permissions (every account of a role at once) stay never; per-account permissions and user management are high (mcp-user-admin.ts).
  { re: /^\/api\/role-permissions(\/|$)/, reason: "who may do what (users, permissions): the AI connector never changes access" },
  { re: /^\/api\/customer-crm\/send-quote$/, reason: "sends a file the AI built to any address: an exfiltration channel (send quotes from the ERP; mail goes through propose_email with its own switch and recipient rules)" },
];

/**
 * Settings keys (PUT /api/kv-config/<key>) the AI connector may ever write:
 * plainly business settings an ERP settings screen writes. Every other key is
 * never, whatever the catalog JSON says: the connector's own switches,
 * permission or sign-in switches, secret-like keys, system / session
 * settings, and any key nobody has reviewed. Checked when the catalog loads
 * (enforceCatalogRoute), at propose time and again at execute time
 * (changeRequestAllowed, on the concrete key).
 */
export const KV_BUSINESS_KEYS: ReadonlySet<string> = new Set([
  "gst_rate_pct",
  "public_holidays",
  "finance_print_footer",
  "coa_stock_map",
  "daily-report-config",
  "org-departments",
  "settings-departments",
  "settings-lead-times",
  "settings-numbering",
  "settings-surcharges",
  "settings-work-calendar",
  "settings-company-hookka",
  "settings-company-ohana",
  "outsource_issue.enforce",
  "variants-config",
]);
/** Never a business key, even if someone adds it to the list above: the connector, access, sign-in, secrets. */
const KV_NEVER_WORDS = /(^mcp|secret|token|password|passwd|totp|2fa|otp|pin$|api[_-]?key|webhook|oauth|smtp|credential|permission|role|access|auth|session|login)/i;
const KV_PREFIX = "/api/kv-config/";
export const KV_NOT_ALLOWED_REASON = "a settings key outside the business allowlist (the AI connector's own switches, access, sign-in and system settings are never changed through it)";

/**
 * A bank name / account / details key (bankAccount, bankAccountNo, bankName, bank: {account}, bankDetails, iban,
 * swift, accountNumber). Owner 2026-12-17: never written through the AI connector on ANY route (a swapped worker
 * or supplier account is salary / payment redirection); staff change them in the ERP themselves. An amount
 * (bankChargeSen) is not a bank detail. scripts/gen-mcp-write-catalog.mjs keeps the same pattern out of bodyKeys.
 */
const BANK_KEY = /(^bank|bank(acc|account|name|details|no|code)|^iban$|^swift|accountno$|account_no$|accountnumber$|account_number$)/i;
export const isBankKey = (k: string): boolean => BANK_KEY.test(k) && !/Sen$/.test(k);
export function hasBankKey(v: unknown, depth = 0): boolean {
  if (depth > 20 || !v || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => hasBankKey(x, depth + 1));
  return Object.entries(v as Record<string, unknown>).some(([k, x]) => isBankKey(k) || hasBankKey(x, depth + 1));
}

/**
 * Bookkeeping, not bank details (owner 2026-12-17): WHICH of the company's own registered accounts a payment or a
 * cash-flow line belongs to. Only this top-level key on these three routes, only a plain code / id, and only one
 * the company has registered (companyAccountError, read as the person at propose AND at execute). A free-text
 * account number or an unregistered value is refused. Everywhere else every bank key stays blocked.
 */
export const COMPANY_ACCOUNT_KEYS: Record<string, { key: string; list: string; what: string }> = {
  "POST /api/payments": { key: "bankAccount", list: "coa", what: "bank (SBK) or cash (SCH) account code" },
  "POST /api/accounting/other-party-payments": { key: "bankAccount", list: "coa", what: "bank (SBK) or cash (SCH) account code" },
  "POST /api/cash-flow": { key: "bankAccountId", list: "cash-flow", what: "company bank account" },
};
const companyAccountSpec = (method: string, routePath: string) => COMPANY_ACCOUNT_KEYS[`${method.toUpperCase()} ${routePath}`] ?? null;
/** The body without the one allowed company-account key (so the bank fence still checks everything else). */
function withoutCompanyAccount(method: string, routePath: string, body: unknown): unknown {
  const spec = companyAccountSpec(method, routePath);
  if (!spec || !isPlain(body) || !(spec.key in body)) return body;
  const { [spec.key]: _picked, ...rest } = body as Record<string, unknown>;
  return rest;
}
/** The company's own registered account codes / ids, read as the person. */
async function registeredCompanyAccounts(read: ChangeDeps["read"], list: string): Promise<Set<string> | null> {
  if (list === "coa") {
    const r = await read("/api/accounting/coa");
    if (r.status !== 200) return null;
    const rows = Array.isArray(obj(r.body).data) ? (obj(r.body).data as unknown[]).map(obj) : [];
    return new Set(rows.filter((x) => x.specialAccountType === "SBK" || x.specialAccountType === "SCH").map((x) => String(x.code ?? "")).filter(Boolean));
  }
  const r = await read("/api/cash-flow");
  if (r.status !== 200) return null;
  const d = obj(obj(r.body).data ?? r.body);
  const rows = Array.isArray(d.bankAccounts) ? (d.bankAccounts as unknown[]).map(obj) : [];
  return new Set(rows.map((x) => String(x.id ?? "")).filter(Boolean));
}
/** The picked company account must be exactly one the company registered (propose and execute). */
export async function companyAccountError(read: ChangeDeps["read"], req: ChangeRequest): Promise<string | null> {
  const hit = matchRoute(req.method, req.path);
  const spec = hit ? companyAccountSpec(req.method, hit.route.path) : null;
  if (!spec || !isPlain(req.body) || !(spec.key in (req.body as Record<string, unknown>))) return null;
  const v = (req.body as Record<string, unknown>)[spec.key];
  if (typeof v !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(v)) return `${spec.key} must be one of the company's own registered ${spec.what}s, not free text or an account number.`;
  const set = await registeredCompanyAccounts(read, spec.list);
  if (!set) return `The company's registered accounts could not be read, so ${spec.key} cannot be checked.`;
  if (!set.has(v)) return `"${v.slice(0, 40)}" is not one of the company's own registered ${spec.what}s.`;
  return null;
}

/** The concrete settings key of a PUT /api/kv-config/<key> path (decoded), or null for any other path. */
export function kvKeyOf(path: string): string | null {
  const p = path.split("?")[0];
  if (!p.startsWith(KV_PREFIX)) return null;
  const raw = p.slice(KV_PREFIX.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Whether the AI connector may write this settings key at all. A customer's Maintenance copy is variants-config:<customer id>. */
export function kvKeyAllowed(key: string): boolean {
  const k = key.trim();
  if (!k || k.includes("/") || KV_NEVER_WORDS.test(k)) return false;
  if (KV_BUSINESS_KEYS.has(k)) return true;
  return /^variants-config:[A-Za-z0-9._~-]+$/.test(k);
}

/** The run-time floor under every catalog entry: a delete or a HARD_NEVER route is never, whatever the JSON says. */
export function enforceCatalogRoute(r: CatalogRoute): CatalogRoute {
  const picked = COMPANY_ACCOUNT_KEYS[`${r.method} ${r.path}`]?.key;
  if (r.bodyKeys?.some((k) => isBankKey(k) && k !== picked)) r = { ...r, bodyKeys: r.bodyKeys.filter((k) => !isBankKey(k) || k === picked) };
  if (isDeleteRoute(r.method, r.path)) return { ...r, tier: "never", reason: NO_DELETE_REASON };
  if (r.path.startsWith(KV_PREFIX) && r.tier !== "never") {
    // A catalogued key route: its own key, or the customer-copy pattern (":key{variants-config…}").
    const key = r.path.slice(KV_PREFIX.length);
    const ok = key.startsWith(":key{variants-config") ? true : !key.startsWith(":") && kvKeyAllowed(key);
    if (!ok) return { ...r, tier: "never", reason: KV_NOT_ALLOWED_REASON };
  }
  const dr = r.deletesRows;
  if (dr) {
    const unallowed = dr.unallowed ?? dr.tables;
    if ((dr.soft && !dr.softAllowed) || (unallowed.length && !dr.replacesOwnLines)) return { ...r, tier: "never", reason: r.tier === "never" ? r.reason : ROWS_DELETE_REASON };
    if (unallowed.length && dr.replacesOwnLines && r.tier === "normal") r = { ...r, tier: "high", reason: `a whole-record edit that rewrites its own lines (${unallowed.join(", ")}): high, and a call may never drop a line` };
  }
  const hard = HARD_NEVER.find((h) => h.re.test(r.path) && (!h.method || h.method === r.method));
  if (hard) return { ...r, tier: "never", reason: r.tier === "never" ? r.reason : hard.reason };
  return r;
}

export const CATALOG: readonly CatalogRoute[] = (catalog as unknown as { routes: CatalogRoute[] }).routes.map(enforceCatalogRoute);

const SEG = "[A-Za-z0-9._~()-]{1,120}"; // ( ) as in bom-tpl-1003-(K); mcp-access.ts CANONICAL_SEGMENT takes them too
/** "/api/x/:id/:act{cancel|start|end}" → a regex with one group per param. */
export function routeRegex(pattern: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const src = pattern
    .split("/")
    .map((seg) => {
      const m = /^:(\w+)(?:\{([^}]+)\})?$/.exec(seg);
      if (!m) return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(m[1]);
      return m[2] ? `(${m[2]})` : `(${SEG})`;
    })
    .join("/");
  return { re: new RegExp(`^${src}$`), names };
}

// Most literal segments first, then constrained params (":key{variants-config…}") before bare ones, like Hono's order.
// Compiled on first use, not at every server start.
let compiled: ReturnType<typeof compileRoutes> | undefined;
const compileRoutes = () => CATALOG.map((r) => {
  const segs = r.path.split("/").filter(Boolean);
  return { r, ...routeRegex(r.path), literals: segs.filter((x) => !x.startsWith(":")).length * 2 + segs.filter((x) => x.startsWith(":") && x.includes("{")).length };
});

/** The catalogued route a concrete method + path hits (the most literal match wins, like Hono's static-before-param order). */
export function matchRoute(method: string, rawPath: string): { route: CatalogRoute; params: Record<string, string> } | null {
  const path = rawPath.split("?")[0].replace(/\/+$/, "") || "/";
  const m = method.toUpperCase();
  let best: { route: CatalogRoute; params: Record<string, string>; literals: number } | null = null;
  for (const c of (compiled ??= compileRoutes())) {
    if (c.r.method !== m) continue;
    const hit = c.re.exec(path);
    if (!hit) continue;
    if (best && best.literals >= c.literals) continue;
    best = { route: c.r, params: Object.fromEntries(c.names.map((n, i) => [n, hit[i + 1]])), literals: c.literals };
  }
  return best ? { route: best.route, params: best.params } : null;
}

/** A catalogued, non-never route — what the write fence (mcp-inner.ts) may arm. A delete never is. */
export function isCatalogWrite(method: string, path: string): boolean {
  const hit = matchRoute(method, path);
  return !!hit && hit.route.tier !== "never" && !isDeleteRoute(method, hit.route.path) && !isDeleteRoute(method, path.split("?")[0]);
}

/** A catalogued settings key (PUT /api/kv-config/<key>, not never): its GET may be read as the person for the before value. */
export function kvReadPaths(path: string): boolean {
  if (!path.startsWith("/api/kv-config/")) return false;
  const hit = matchRoute("PUT", path);
  return !!hit && hit.route.tier !== "never" && hit.route.path !== "/api/kv-config/:key";
}

/**
 * Modules the admin page lists: every module with at least one callable route.
 * `high` also counts a normal route that takes a body: callTier() raises such a
 * call to high-risk at run time when the body carries money (a price, rate,
 * amount), a cancel / void / reopen, a deactivate, or a list of lines, so the
 * module needs its High-risk switch even when no route is high on its own.
 * Without it (owner 2026-12-20) sofa-combos, supplier-materials and 35 more
 * showed "no high-risk" and every such change in them was refused, with no way
 * to allow it. A module whose routes take no body at all can never be raised and
 * keeps showing none.
 */
export function catalogModules(): { module: string; normal: number; high: number }[] {
  const by = new Map<string, { normal: number; high: number }>();
  for (const r of CATALOG) {
    if (r.tier === "never") continue;
    const e = by.get(r.module) ?? { normal: 0, high: 0 };
    e[r.tier] += 1;
    if (r.tier === "normal" && (r.bodyKeys ?? []).length > 0) e.high += 1;
    by.set(r.module, e);
  }
  return [...by.entries()].map(([module, n]) => ({ module, ...n })).sort((a, b) => (a.module < b.module ? -1 : 1));
}

// ── switches: one per module + one HIGH per module, all default OFF ─────────

export const moduleSwitchKey = (module: string, high: boolean): string => `mcp_module${high ? "_high" : ""}_${module}`;

async function readSwitch(db: Db, key: string): Promise<boolean> {
  try {
    const r = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind(key).first<Record<string, unknown>>();
    if (!r) return false;
    return (JSON.parse(String(r.value ?? "")) as { enabled?: unknown })?.enabled === true;
  } catch {
    return false;
  }
}

export async function setModuleSwitch(db: Db, module: string, high: boolean, enabled: boolean, by: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(moduleSwitchKey(module, high), JSON.stringify({ enabled, by, at: now }), now)
    .run();
}

/** Every module's two switches (admin page, tools/list, whoami). */
export async function moduleSwitches(db: Db): Promise<Record<string, { on: boolean; high: boolean }>> {
  const mods = catalogModules().map((m) => m.module);
  const keys = mods.flatMap((m) => [moduleSwitchKey(m, false), moduleSwitchKey(m, true)]);
  const on = new Set<string>();
  try {
    const ph = keys.map(() => "?").join(",");
    const res = await db.prepare(`SELECT key, value FROM kv_config WHERE key IN (${ph})`).bind(...keys).all<Record<string, unknown>>();
    for (const r of res.results ?? []) {
      try {
        if ((JSON.parse(String(r.value ?? "")) as { enabled?: unknown })?.enabled === true) on.add(String(r.key));
      } catch {
        /* a broken value is off */
      }
    }
  } catch {
    for (const k of keys) if (await readSwitch(db, k)) on.add(k);
  }
  return Object.fromEntries(mods.map((m) => [m, { on: on.has(moduleSwitchKey(m, false)), high: on.has(moduleSwitchKey(m, true)) }]));
}

export const MODULE_OFF = (module: string) => `AI changes to ${areaWords(module)} are switched off by your admin. Ask them to turn it on, or make the change in Hookka yourself.`;
export const MODULE_HIGH_OFF = (module: string) => `High-risk AI changes to ${areaWords(module)} (cancel, void, money, salary, access, mass changes) are switched off by your admin. Ask them to turn it on, or make the change in Hookka yourself.`;

/** null = this module + tier may run now (the main switch is checked by the caller, kindAllowed). */
export async function moduleAllowed(db: Db, module: string, tier: Tier): Promise<string | null> {
  if (tier === "never") return "The AI connector can never do this.";
  if (!(await readSwitch(db, moduleSwitchKey(module, false)))) return MODULE_OFF(module);
  if (tier === "high" && !(await readSwitch(db, moduleSwitchKey(module, true)))) return MODULE_HIGH_OFF(module);
  return null;
}

// ── reading values out of a GET reply ───────────────────────────────────────

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** `jobCards[id=jc-1].dueDate` (relative to the document, docOf) — dots, and `name[key=value]` to pick one element of an array. */
export function getPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (cur === undefined || cur === null) return undefined;
    const m = /^(\w*)\[(\w+)=([^\]]*)\]$/.exec(part);
    if (m) {
      const list = m[1] ? obj(cur)[m[1]] : cur;
      cur = Array.isArray(list) ? list.find((x) => s(obj(x)[m[2]]) === m[3]) : undefined;
    } else {
      cur = Array.isArray(cur) && /^\d+$/.test(part) ? cur[Number(part)] : obj(cur)[part];
    }
  }
  return cur;
}

/** The document object in a GET reply ({success, data} or the bare object). */
export function docOf(body: unknown): Obj {
  const b = obj(body);
  return b.data !== undefined && (b.success !== undefined || Object.keys(b).length <= 4) && !Array.isArray(b.data) ? obj(b.data) : b;
}

/** A value in words (mcp-words.ts). `full` = never shortened (the confirm summary and the in-app Approve page). */
export function show(field: string, v: unknown, full = false, names: Record<string, string> = {}): string {
  if (v === undefined) return "(not shown to you)";
  const t = oneLine(valueWords(field, v, names));
  return full || t.length <= 200 ? t : `${t.slice(0, 197)}...`;
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null) || (s(a) === s(b) && typeof a !== "object" && typeof b !== "object");

// ── the payload a proposal stores ───────────────────────────────────────────

export type ChangeRequest = {
  method: string;
  path: string;
  /** A JSON object for most routes; an array / true / false for a settings value of that shape. */
  body: unknown;
  /** Body keys a named wrapper sends that the scanner could not see (the route passes its body to a helper). Server-built, never from the AI. */
  extraKeys?: string[];
  /** Keys the ERP screen sets from who is signed in (a leave's approvedBy = the person's name). Server-built by a named tool, never from the AI. */
  serverKeys?: string[];
  /** A file for one of the four attachment routes (lib/mcp-attachments.ts). Server-built by propose_attachment, never from the AI. */
  upload?: UploadSpec;
};
/** watch = not changed by the call, only checked again before it runs (a decision's status). */
/** upsertKey: a list the ERP only adds to or updates; its rows are matched on this field and a row not sent is not shown removed. */
export type DocField = { label: string; get: string; intended: unknown; before: unknown; watch?: boolean; upsertKey?: string };
export type DocWatch = {
  resource: string;
  id: string;
  number: string;
  /** The one part of the document this changes (a job card of a production order): a bulk may change several parts of one document. */
  part?: string;
  /** GET that shows the document ("" = none); `{id}` is filled from the create reply. */
  readPath: string;
  /** readPath is a list: the document is the row whose fields equal these values. */
  pick?: Record<string, string>;
  fields: DocField[];
  /** For a create: which request makes it, and where its id / number are in the reply. */
  createdBy?: { request: number; idAt: string; numberAt: string; readPath: string };
  /** Display only, filled at propose time: the record as staff name it, its company, and names for the ids it holds. */
  who?: string;
  company?: string;
  names?: Record<string, string>;
};
export type ChangePayload = {
  name: string;
  module: string;
  tier: Tier;
  requests: ChangeRequest[];
  docs: DocWatch[];
  title: string;
  /** Display only: a propose_change whose first line is rebuilt once the record has been read (title = the line before that). */
  generic?: { method: string; path: string; label?: string; title: string };
  /** Extra outcome lines (e.g. which production orders the ERP re-dates). */
  notes?: string[];
  /** The body came from the AI (approve / reject by path): only the route's own keys, never widened. */
  aiBody?: boolean;
  /**
   * Undo (owner 2026-12-16, PR B): the reverse of AI change `undoOf`. Always
   * tier "high" (waits for the in-app Approve); `gateTier` = the module switch
   * the ORIGINAL change needed, so an undo needs the same switches it did.
   */
  undoOf?: string;
  gateTier?: Tier;
  /**
   * Bulk change (owner 2026-12-16, PR E; lib/mcp-bulk.ts): row i is requests[i]
   * + docs[i], with its own module and tier. Always tier "high" as a whole;
   * on Approve each row runs on its own (stale check, audit, result).
   */
  bulkRows?: { module: string; tier: Tier; title: string }[];
};

/** Keys never accepted from the AI on any route: identity / tenant / actor fields the session decides. */
export const BLOCKED_KEYS = new Set(["orgId", "org_id", "tenantId", "tenant_id", "createdBy", "created_by", "updatedBy", "updated_by", "approvedBy", "actorUserId", "actorUserName", "changedBy", "userId", "user_id", "force", "overrideToken", "skipChecks", "skipValidation", "_method"]);

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIST = 1000;

/** A settings value of a list / boolean shape: the right type, every item valid, no duplicates. null = fine. */
export function valueShapeError(shape: ValueShape, body: unknown): string | null {
  if (shape.type === "boolean") return typeof body === "boolean" ? null : "This setting is on / off: send true or false.";
  if (shape.type !== "list") return null;
  if (!Array.isArray(body)) return "This setting is a list: send the whole list (a JSON array).";
  if (body.length > MAX_LIST) return `At most ${MAX_LIST} items.`;
  const ids = new Set<string>();
  for (const it of body) {
    let id: string;
    if (shape.item === "ymd") {
      if (typeof it !== "string" || !YMD_RE.test(it) || Number.isNaN(Date.parse(`${it}T00:00:00Z`))) return `Every item must be a date YYYY-MM-DD (got ${JSON.stringify(it)}).`;
      id = it;
    } else if (shape.item === "text") {
      if (typeof it !== "string" || !it.trim() || it.length > 120) return "Every item must be a short text.";
      id = it.trim().toLowerCase();
    } else {
      if (!it || typeof it !== "object" || Array.isArray(it)) return "Every item must be a JSON object.";
      for (const k of Object.keys(it as Obj)) if (DELETE_KEY.test(k)) return `"${k}" would delete through an edit — the AI connector never deletes.`;
      id = shape.idField ? s((it as Obj)[shape.idField]) : JSON.stringify(it);
      if (shape.idField && !id) return `Every item needs its ${shape.idField}.`;
    }
    if (ids.has(id)) return `${JSON.stringify(id)} is in the list twice.`;
    ids.add(id);
  }
  return null;
}

/** A list setting can only grow: every item there NOW must still be in the new list (taking one out is a delete). null = fine. */
export function listRemovalError(shape: ValueShape | undefined, current: unknown, next: unknown): string | null {
  if (shape?.type !== "list" || !Array.isArray(current)) return null;
  if (!Array.isArray(next)) return "This setting is a list.";
  const idOf = (it: unknown) => (shape.item === "object" ? (shape.idField ? s(obj(it)[shape.idField]) : JSON.stringify(it)) : shape.item === "text" ? s(it).trim().toLowerCase() : s(it));
  const kept = new Set(next.map(idOf));
  const gone = current.map(idOf).filter((id) => id && !kept.has(id));
  return gone.length ? `It would take out ${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ` and ${gone.length - 5} more` : ""} — removing is a delete, and the AI connector never deletes. Do that in the ERP.` : null;
}

const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Every key at every depth (review 2026-12-15): no delete / hide / trash, no
 * identity or tenant field, no password or PIN, no file the AI built, no
 * prototype keys. `serverKeys` are allowed at the top level only.
 */
export function deepBodyError(body: unknown, module: string, serverKeys: string[] = [], subjectKeys: string[] = []): string | null {
  const walk = (v: unknown, depth: number, where: string): string | null => {
    if (depth > 12) return "The body is nested too deeply.";
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const e = walk(v[i], depth + 1, `${where}[${i}]`);
        if (e) return e;
      }
      return null;
    }
    if (!isPlain(v)) return null;
    for (const [k, val] of Object.entries(v)) {
      const at = where ? `${where}.${k}` : k;
      if (k === "__proto__" || k === "constructor" || k === "prototype") return `"${at}" is not a field.`;
      if (DELETE_KEY.test(k)) return `"${at}" would delete through an edit — the AI connector never deletes. Do that in the ERP.`;
      if (HIDE_TRUE.test(k) && !isOffFlag(val)) return `"${at}" hides / trashes the record — that counts as a delete, and the AI connector never deletes. Do that in the ERP.`;
      if (ACTIVE_KEY.test(k) && isOffFlag(val) && HIDE_ON_DEACTIVATE.has(module)) return `"${at}: ${JSON.stringify(val)}" takes the record off every list — that counts as a delete, and the AI connector never deletes. Do that in the ERP.`;
      if (SECRET_KEY.test(k)) return `"${at}" is a password / PIN — never set through the AI connector.`;
      if (FILE_KEY.test(k)) return `"${at}" is a file the AI built — the AI connector never sends one; the ERP makes its own documents.`;
      if (BLOCKED_KEYS.has(k) && !(depth === 0 && serverKeys.includes(k)) && !subjectKeys.includes(k)) return `"${at}" is set by the ERP from who is signed in — it cannot be sent.`;
      if (STATUS_KEY.test(k) && typeof val === "string" && DELETE_VALUE.test(val.trim())) return `"${at}: ${JSON.stringify(val)}" deletes or hides the record — the AI connector never deletes. Do that in the ERP.`;
      const e = walk(val, depth + 1, at);
      if (e) return e;
    }
    return null;
  };
  return walk(body, 0, "");
}

const MONEY_KEY = /sen$|rate|price|cost|amount|salary|wage|payout|fee|commission|discount|credit|outstanding|bank|tax|gst|duty|customs|valuation|allowance|bonus|deduction|penalt|currency|margin|markup|surcharge/i;
const STATUS_KEY = /^(status|state|action|lifecycle|approvalState|newStatus|toStatus)$/i;
const UNDO_VALUE = /cancel|void|revers|reopen|inactive|deactiv|unpost|undo|revert|writ\w*-?off|retir|block|discontinu|suspend|terminat|resign|dispos/i;

/**
 * The tier of ONE call (review 2026-12-15): the route's tier, raised to high
 * for money (a *Sen / rate / price / salary / bank key at any depth), a
 * cancel / void / reverse / reopen / deactivate, or a list of lines.
 */
export function callTier(route: CatalogRoute, body: unknown): { tier: Tier; why: string[] } {
  if (route.tier !== "normal") return { tier: route.tier, why: [] };
  const why = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 12) return;
    if (Array.isArray(v)) {
      if (depth <= 1 && v.some(isPlain)) why.add("a list of lines");
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!isPlain(v)) return;
    for (const [k, val] of Object.entries(v)) {
      if (MONEY_KEY.test(k)) why.add(`money (${k})`);
      if (STATUS_KEY.test(k) && typeof val === "string" && UNDO_VALUE.test(val)) why.add(`${k} ${val}`);
      if (ACTIVE_KEY.test(k) && isOffFlag(val)) why.add("deactivate");
      walk(val, depth + 1);
    }
  };
  walk(body, 0);
  return why.size ? { tier: "high", why: [...why] } : { tier: "normal", why: [] };
}

/**
 * A merge list (route.mergeLists) is allowed without a read-back because the ERP merges it: refuse it unless the
 * body also sends the merge flag, and check every entry (a typo'd height would add a cell, not change one).
 * null = fine.
 */
export function mergeListsError(route: CatalogRoute, body: unknown): string | null {
  if (!isPlain(body)) return null;
  for (const [key, spec] of Object.entries(route.upsertLists ?? {})) {
    const v = body[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || !v.every(isPlain)) return `"${key}" must be a list of entries (objects).`;
    for (const x of v as Obj[]) {
      for (const k of spec.required) if (x[k] === undefined || x[k] === null || x[k] === "") return `Every "${key}" entry needs "${k}".`;
      for (const k of Object.keys(x)) if (!(k in spec.item)) return `"${key}" entries take only ${Object.keys(spec.item).join(", ")} (got "${k}").`;
      const wrong = bodyTypeError(spec.item, x);
      if (wrong) return `"${key}" entry: ${wrong}`;
      if (spec.positive && !(Number(x[spec.positive]) > 0)) return `"${key}" entry ${spec.positive} must be more than 0: the ERP removes the stored entry on 0, and the AI connector never deletes.`;
    }
  }
  if (!route.mergeLists) return null;
  for (const [key, spec] of Object.entries(route.mergeLists)) {
    const v = body[key];
    if (v === undefined) continue;
    if (!Array.isArray(v)) return `"${key}" must be a list of entries (null would clear every one — change it in the ERP).`;
    if (body[spec.mode] !== spec.equals) return `"${key}" can only be sent with "${spec.mode}": "${spec.equals}" — the ERP then merges the entries into what is stored, so none can be dropped.`;
    for (const x of v) {
      if (!isPlain(x)) return `"${key}" must be a list of entries (objects).`;
      for (const k of spec.required) if (x[k] === undefined || x[k] === null || x[k] === "") return `Every "${key}" entry needs "${k}".`;
      for (const k of Object.keys(x)) if (!(k in spec.item)) return `"${key}" entries take only ${Object.keys(spec.item).join(", ")} (got "${k}").`;
      const bad = bodyTypeError(spec.item, x);
      if (bad) return `"${key}" entry: ${bad}`;
      if (typeof x.height === "string" && x.height !== x.height.trim()) return `"${key}" entry height "${x.height}" has spaces around it — it would be stored as a new cell instead of changing the real one.`;
      if (typeof x.priceSen === "number" && x.priceSen < 0) return `"${key}" entry priceSen cannot be negative.`;
    }
  }
  return null;
}

/** The body without its merge lists (they are checked by mergeListsError, not by the dropped-line check). */
const withoutMergeLists = (route: CatalogRoute, body: unknown): unknown => {
  const keys = [...Object.keys(route.mergeLists ?? {}), ...Object.keys(route.upsertLists ?? {})];
  return keys.length && isPlain(body) ? Object.fromEntries(Object.entries(body).filter(([k]) => !keys.includes(k))) : body;
};

/** A list holding at least one object, at any depth (lines, not a list of plain ids). */
export function hasObjArray(v: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (Array.isArray(v)) return v.some((x) => isPlain(x) || (Array.isArray(x) && hasObjArray(x, depth + 1)));
  return isPlain(v) && Object.values(v).some((x) => hasObjArray(x, depth + 1));
}

/** An empty list, at any depth: sent in an edit it clears whatever is stored there. */
export function hasEmptyList(v: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (Array.isArray(v)) return !v.length || v.some((x) => hasEmptyList(x, depth + 1));
  return isPlain(v) && Object.values(v).some((x) => hasEmptyList(x, depth + 1));
}

/** The route rewrites the lines of the record it is called on (allowDelete why "own lines"), :param or not. */
export const isOwnLinesRoute = (r: CatalogRoute): boolean => /^own lines/i.test(r.allowDelete?.why ?? "");

const NOT_FOUND = "This record was not found, or you may not open it. Check the number and ask the AI again.";
const LINES_UNREADABLE = "The lines there now could not be read, so the AI cannot be sure that none would be removed. Try again, or change it in Hookka yourself.";

/**
 * An "own lines" route deletes the record's lines and inserts the ones sent
 * (round 3 of the #1753 review): read what is there NOW and require every
 * line to be sent again. No read-back = refused. null = fine.
 */
export async function ownLinesError(deps: { read: ChangeDeps["read"] }, route: CatalogRoute, params: Record<string, string>, body: unknown): Promise<string | null> {
  if (!isOwnLinesRoute(route)) return null;
  const sp = route.allowDelete?.ownLines;
  if (!sp) return "The AI cannot check the lines of this record, and sending them again could remove one. Change it in Hookka yourself.";
  const b = isPlain(body) ? body : {};
  let need = "";
  const param = (n: string) => {
    if (!s(params[n])) need = n;
    return s(params[n]);
  };
  const fromBody = (n: string) => {
    const v = b[n];
    if (typeof v !== "string" || !v.trim()) need = n;
    return typeof v === "string" ? v.trim() : "";
  };
  const path = sp.read.replace(/:(\w+)/g, (_m, n: string) => encodeURIComponent(param(n))).replace(/\{(\w+)\}/g, (_m, n: string) => encodeURIComponent(fromBody(n)));
  if (need) return `"${need}" is missing, so the lines there now cannot be checked. Ask the AI to send it.`;
  const [rp, qs] = path.split("?");
  const r = qs ? await deps.read(rp, Object.fromEntries(new URLSearchParams(qs))) : await deps.read(rp);
  if (r.status !== 200) return LINES_UNREADABLE;
  let rows: unknown = sp.rows ? getPath(r.body, sp.rows) : obj(r.body).data;
  if (sp.pick) {
    const want = Object.entries(sp.pick).map(([k, v]) => [k, v.replace(/:(\w+)/g, (_m, n: string) => s(params[n]))] as const);
    rows = Array.isArray(rows) ? rows.find((x) => isPlain(x) && want.every(([k, v]) => s(x[k]) === v)) : undefined;
    if (!rows) return LINES_UNREADABLE;
  }
  if (sp.sub) rows = obj(rows)[sp.sub];
  if (sp.mayBeNone && (rows === undefined || rows === null)) rows = [];
  if (!Array.isArray(rows)) return LINES_UNREADABLE;
  for (const [k, v] of Object.entries(b)) if (k !== sp.body && hasObjArray(v)) return `"${k}" holds lines the AI cannot read back — only "${sp.body}" can be sent here.`;
  const sent = b[sp.body];
  if (sent === undefined && sp.omitKeeps) return null;
  if (sent !== undefined && !Array.isArray(sent)) return `"${sp.body}" must be the list of lines.`;
  // Keys and amounts are read the way the route reads them (round 4): String(), never trimmed — a key with spaces
  // around it would be stored as a new line while the real one is deleted, so it is refused; an amount counts
  // only if Math.round(Number(x)) > 0 (0.4 rounds to 0 and the route skips the line).
  const keyOf = (x: unknown) => sp.key.map((k) => (sp.upper?.includes(k) ? s(obj(x)[k]).toUpperCase() : s(obj(x)[k]))).join(" / ");
  for (const x of Array.isArray(sent) ? sent : []) {
    if (!isPlain(x)) return `"${sp.body}" must be a list of lines (objects).`;
    for (const k of sp.key) {
      const v = s(x[k]);
      if (v !== v.trim()) return `"${sp.body}" has ${k} "${v}" with spaces around it — the ERP would store it as a new line and drop the real one. Send it exactly as it is now.`;
    }
  }
  const kept = (x: Obj) => (!sp.positive || Math.round(Number(x[sp.positive])) > 0) && (!sp.positiveAny || sp.positiveAny.some((k) => x[k] === true || Math.round(Number(x[k])) > 0));
  const counted = (Array.isArray(sent) ? sent : []).filter((x) => isPlain(x) && kept(x)).map(keyOf);
  const pool = new Map<string, number>();
  for (const k of counted) pool.set(k, (pool.get(k) ?? 0) + 1);
  const gone: string[] = [];
  const rowOf = (row: unknown): unknown => (sp.rowKey ? Object.fromEntries(sp.key.map((k, i) => [k, obj(row)[sp.rowKey![i]]])) : row);
  for (const row of rows) {
    const k = keyOf(rowOf(row));
    const n = pool.get(k) ?? 0;
    if (n > 0) pool.set(k, n - 1);
    else gone.push(k ? (isRecordId(k) ? shortId(k) : k) : "(a line)");
  }
  if (gone.length) return `"${keyWords(sp.body)}" would drop ${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ` and ${gone.length - 5} more` : ""} (${sp.key.map(keyWords).join(" / ")}) — this change replaces every line, so leaving one out${sp.positive ? ` or sending it with ${sp.positive} that rounds to 0` : ""} deletes it, and the AI connector never deletes. Send every line there now.`;
  return null;
}

/**
 * A change that is fine on some records but would send company data outside
 * on others (turning a public "anyone" guest link back on): the record is read
 * as the person at propose and again just before the write, and the change
 * runs only while it is in an allowed state. Not found, not readable or any
 * other state = refused. null = fine.
 */
export async function beforeStateError(deps: { read: ChangeDeps["read"] }, route: CatalogRoute, params: Record<string, string>): Promise<string | null> {
  const sp = route.onlyWhen;
  if (!sp) return null;
  const want = Object.entries(sp.pick).map(([k, v]) => [k, fillPath(v, params)] as const);
  const first = want[0]?.[1] ?? "";
  if (sp.after && !/^\d{1,12}$/.test(first)) return NOT_FOUND;
  const r = await deps.read(fillPath(sp.read, params), sp.after ? { [sp.after]: String(Number(first) + 1) } : undefined);
  if (r.status !== 200) return `${route.label ?? "The record"} could not be checked just now, so the AI cannot make this change. Do it in Hookka yourself.`;
  const rows = getPath(r.body, sp.rows);
  const doc = Array.isArray(rows) ? rows.find((x) => isPlain(x) && want.every(([k, v]) => s(x[k]) === v)) : undefined;
  if (!isPlain(doc)) return NOT_FOUND;
  // An allow-list, not a block-list (review of #1772): a missing field or "ANYONE" is refused too.
  return sp.allow.some((v) => v === doc[sp.field]) ? null : sp.why;
}

/**
 * A whole-list PUT (PO items, a product's BOM, a supplier's materials …) may
 * edit and add lines, never drop one (review 2026-12-15, keep-lines.ts): every
 * line / entry the record has NOW must still be sent, at every level. A list
 * the read does not show cannot be checked, so it is refused. null = fine.
 */
export function childDropError(current: Obj | null, body: unknown): string | null {
  if (!isPlain(body)) return null;
  for (const [k, v] of Object.entries(body)) {
    if (!hasArray(v)) continue;
    if ((!current || !(k in current)) && Array.isArray(v) && !v.length) return `"${k}" is sent empty and the AI cannot read what is there now, so it could clear it — leave "${k}" out.`;
    if ((!current || !(k in current)) && !hasObjArray(v)) continue; // a list of plain ids the read does not show (lineFgBatches): not lines
    if (!current || !(k in current)) return `"${k}" holds lines the AI cannot read back, so it cannot check that none is dropped — change it in the ERP.`;
    const e = linesDropError(current[k], v, k);
    if (e) return e.replace(/\b[a-z]{1,8}[-_][0-9a-z-]*\d[0-9a-z-]*\b/g, shortId);
  }
  return null;
}

/**
 * Sign-in identifiers of an EXISTING account (#1764 security review): changing
 * one and then using "forgot password" / "reset PIN" hands the account to
 * whoever owns the new value — an account takeover. Never through the AI
 * connector, at any depth; change them in the ERP. A new account (invite,
 * create) is given its own address — that is shown to the person approving.
 *   users    email (password login, Google sign-in, forgot-password)
 *   workers  empNo (worker app login), phone / mobile (reset-PIN proof: last 4 digits)
 */
const LOGIN_ID_KEYS: Record<string, RegExp> = {
  users: /^(email|e_mail|loginEmail|login_email|username|userName|login)$/i,
  workers: /^(empNo|emp_no|employeeNo|phone|mobile|phoneNumber|phone_number)$/i,
};
export function loginIdentifierError(r: { method: string; path: string; module: string }, body: unknown): string | null {
  const re = LOGIN_ID_KEYS[r.module];
  if (!re || (r.method === "POST" && !r.path.includes(":"))) return null;
  const walk = (v: unknown, depth: number, where: string): string | null => {
    if (depth > 12) return null;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const e = walk(v[i], depth + 1, `${where}[${i}]`);
        if (e) return e;
      }
      return null;
    }
    if (!isPlain(v)) return null;
    for (const [k, val] of Object.entries(v)) {
      const at = where ? `${where}.${k}` : k;
      if (re.test(k)) return `"${at}" is how this account signs in or recovers its password / PIN — changing it through the AI connector could hand the account to someone else, so it is never done here. Change it in the ERP.`;
      const e = walk(val, depth + 1, at);
      if (e) return e;
    }
    return null;
  };
  return walk(body, 0, "");
}

const NEVER_DELETES = "The AI connector can never do this: it never deletes or removes anything. Do it in Hookka yourself.";
const NEVER_ALLOWED = "The AI connector can never do this. Do it in Hookka yourself.";
// Why it is closed is kept beside the sentence, for the AI (`ai`), never in it.

/** The write fence for one request: a catalogued, non-never, non-delete route; a body of the route's shape with only keys that route reads. */
export function changeRequestAllowed(req: ChangeRequest): { ok: true; route: CatalogRoute } | { ok: false; error: string; ai?: Obj } {
  // An attachment: only the four upload shapes of lib/mcp-attachments.ts, the file checked again. The raw routes stay never.
  if (req.upload) {
    const e = uploadRequestError(req.method, req.path, req.upload);
    const r = e ? null : uploadRoute(req.method, req.path, req.upload);
    return r ? { ok: true, route: r } : { ok: false, error: `The AI connector cannot attach this: ${e ?? "not an attachment route"}.` };
  }
  const hit = matchRoute(req.method, req.path);
  if (!hit) return { ok: false, error: "Hookka has no such change. Ask the AI to look up the right one." };
  const r = hit.route;
  if (isDeleteRoute(req.method, r.path) || isDeleteRoute(req.method, req.path)) return { ok: false, error: NEVER_DELETES };
  if (r.tier === "never") return { ok: false, error: NEVER_ALLOWED, ai: { why: r.reason } };
  // The concrete settings key, checked on its own (propose and execute both come through here).
  const kvKey = kvKeyOf(req.path);
  if (kvKey !== null && !kvKeyAllowed(kvKey)) return { ok: false, error: "This setting cannot be changed through the AI connector. Change it in Hookka under Settings.", ai: { setting: kvKey.slice(0, 60), why: KV_NOT_ALLOWED_REASON } };
  // Bank details (every route, any depth): a swapped account is salary / payment redirection. Never written through the connector.
  if (hasBankKey(withoutCompanyAccount(req.method, r.path, req.body))) return { ok: false, error: `The AI connector can never send bank details (bank name / account / IBAN / SWIFT)${kvKey !== null ? ` in "${kvKey.slice(0, 60)}"` : ""}: change them in Hookka yourself.` };
  if (r.value && r.value.type !== "object") {
    const bad = valueShapeError(r.value, req.body) ?? deepBodyError(req.body, r.module);
    return bad ? { ok: false, error: bad } : { ok: true, route: r };
  }
  // A field the ERP clears when it is left out / empty must be sent, with a value (round 3: {} or no body cleared the valuation).
  if (r.noClear?.length) {
    if (!isPlain(req.body)) return { ok: false, error: `The body must be a JSON object with ${r.noClear.map((k) => `"${k}"`).join(", ")} — the ERP clears the stored value when it is left out.` };
    for (const k of r.noClear) {
      const v = (req.body as Obj)[k];
      if (v === undefined || v === null || v === 0 || v === "" || v === false || (typeof v === "string" && (/^\s*(0+(\.0*)?|null|undefined)?\s*$/i.test(v))))
        return { ok: false, error: `"${k}" must be sent with a value — left out or empty, the ERP deletes the stored value, and the AI connector never deletes. Do that in the ERP.` };
    }
  }
  if (req.body === null || req.body === undefined) return { ok: true, route: r };
  if (typeof req.body !== "object" || Array.isArray(req.body)) return { ok: false, error: "The AI sent this change in a form Hookka cannot read. Ask it to try again.", ai: { body: "must be a JSON object" } };
  const allowed = new Set([...r.bodyKeys, ...(req.extraKeys ?? [])]);
  const server = new Set(req.serverKeys ?? []);
  const deep = deepBodyError(req.body, r.module, [...server].filter((k) => allowed.has(k)), r.subjectKeys ?? []);
  if (deep) return { ok: false, error: deep };
  const login = loginIdentifierError(r, req.body);
  if (login) return { ok: false, error: login };
  for (const k of Object.keys(req.body as Obj)) {
    if (server.has(k) && allowed.has(k)) continue;
    if (!allowed.has(k)) {
      const known = [...allowed].filter((x) => !BLOCKED_KEYS.has(x));
      return { ok: false, error: `This change does not take "${keyWords(k)}".${known.length ? ` It takes: ${known.slice(0, 40).map(keyWords).join(", ")}.` : " The AI has to use one of its named tools for it."}`, ai: { field: k, fieldsItTakes: known } };
    }
  }
  const typed = bodyTypeError(r.bodyTypes, req.body);
  if (typed) return { ok: false, error: typed };
  return { ok: true, route: r };
}

/** How one record is named on a card: the number and name staff use, else a short id. */
export function docName(d: DocWatch): string {
  if (d.who) return oneLine(d.who);
  if (d.createdBy) return `New ${nounFor(d.resource)}`;
  const t = d.number || d.id || "";
  return t ? oneLine(isRecordId(t) ? shortId(t) : t) : areaWords(d.resource);
}
const nounFor = (module: string) => areaWords(module).replace(/s$/, "");

/** The stored key a value is read by: the label when it is one, else the last part of where it is read. */
const keyOfField = (f: DocField): string => (/^[A-Za-z0-9_]+$/.test(f.label) ? f.label : /([A-Za-z0-9_]+)$/.exec(f.get)?.[1] ?? f.label);

/** The summary lines: one per field, "Label: before -> after". The record is named only when the card covers several. */
export function changeLines(p: ChangePayload, full = false): string[] {
  const plain = plainJobCard(p);
  if (plain) return plainLines(plain);
  const out: string[] = [];
  const several = p.docs.length > 1 || Array.isArray(p.bulkRows);
  for (const d of p.docs) {
    const head = several ? `${docName(d)} · ` : "";
    if (!d.fields.length) {
      out.push(docName(d));
      continue;
    }
    const val = (key: string, v: unknown) => show(key, v, full, d.names);
    for (const f of d.fields) {
      const key = keyOfField(f);
      const label = oneLine(fieldWords(f.label));
      const inside = f.watch ? null : listChanges(f.label, f.before, f.intended, f.upsertKey);
      if (inside?.length) {
        for (const c of inside) out.push(`${head}${oneLine(fieldWords(c.field))}: ${val(c.key, c.before)} -> ${val(c.key, c.after)}`);
        continue;
      }
      if (f.watch) out.push(`${head}${label} is now ${val(key, f.before)} (checked again before it is saved)`);
      // A new record has no old value.
      else if (d.createdBy && f.before === undefined) out.push(`${head}${label}: ${val(key, f.intended)}`);
      else out.push(`${head}${label}: ${val(key, f.before)} -> ${val(key, f.intended)}`);
    }
  }
  return out;
}

/**
 * Before -> after per field, from the before-read stored with the proposal
 * (the in-app Approve list, redesign 2026-12-16). Never shortened. A watched
 * field (checked again before it runs) has no "after" of its own.
 */
export function changePairs(p: ChangePayload): { doc: string; field: string; before: string; after: string; key: string }[] {
  const plain = plainJobCard(p);
  if (plain) return plain.changes.map((c) => ({ doc: plain.facts.map((f) => f.value).join(" · "), field: c.label, before: c.before, after: c.after, key: c.label }));
  // `key` = the stored field code: what hides a value from someone who may not see it (mcp-delegation.ts).
  const out: { doc: string; field: string; before: string; after: string; key: string }[] = [];
  for (const d of p.docs ?? []) {
    const doc = docName(d);
    const val = (key: string, v: unknown) => show(key, v, true, d.names);
    for (const f of d.fields ?? []) {
      if (f.watch) continue;
      const inside = listChanges(f.label, f.before, f.intended, f.upsertKey);
      if (inside?.length) {
        for (const c of inside) out.push({ doc, field: oneLine(fieldWords(c.field)), before: val(c.key, c.before), after: val(c.key, c.after), key: c.field });
        continue;
      }
      out.push({ doc, field: oneLine(fieldWords(f.label)), before: val(keyOfField(f), f.before), after: val(keyOfField(f), f.intended), key: f.label });
    }
  }
  return out;
}

/**
 * The switched-on modules this person could change themselves (their ERP
 * permission for at least one of the module's routes) — the staff header chip.
 */
export async function modulesYouCanChange(deps: Pick<ChangeDeps, "can" | "role">, switches: Record<string, { on: boolean; high: boolean }>): Promise<string[]> {
  const memo = new Map<string, Promise<boolean>>();
  const can = (r: string, a: string) => {
    const k = `${r}:${a}`;
    if (!memo.has(k)) memo.set(k, deps.can(r, a));
    return memo.get(k)!;
  };
  const out: string[] = [];
  for (const [module, sw] of Object.entries(switches)) {
    if (!sw.on) continue;
    for (const r of CATALOG) {
      if (r.module !== module || r.tier === "never" || (r.tier === "high" && !sw.high)) continue;
      if (!(await missingRoutePermission({ can, role: deps.role }, r))) {
        out.push(module);
        break;
      }
    }
  }
  return out.sort();
}

/**
 * A path as it may be shown or logged: an invite token in the path (POST
 * /api/users/invites/:token/resend) is a live sign-in secret, so titles, the
 * summary, the "Done" text and audit entries show "[invite token]" instead
 * (#1764 follow-up). The stored proposal keeps the real path to run it.
 */
export function shownPath(path: string): string {
  return String(path).replace(/^(\/api\/users\/invites\/)[^/]+/i, "$1[invite token]");
}

/** A list for a summary, never cut silently: "a, b, c +4 more". */
export function listWithMore(items: string[], max = 15): string {
  return items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} +${items.length - max} more`;
}

/** A re-enable of a disabled account: PUT /api/users/:id with isActive on, the account off now. */
function reenablesUser(route: CatalogRoute, body: unknown, current: Obj | null): boolean {
  if (route.method !== "PUT" || route.path !== "/api/users/:id" || !isPlain(body)) return false;
  const on = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
  return on((body as Obj).isActive) && (current === null || !on(current.isActive));
}

/** The last line of every card: nothing has happened yet, and what to do. */
export const closingLine = (tier: Tier): string =>
  tier === "high"
    ? "Nothing is saved yet. This is a high-risk change: say yes here, then open Settings → AI Connector → Approvals in Hookka and click Approve."
    : "Nothing is saved yet. Say yes here and it is saved under your name.";

/** The company line: every company the changed records belong to. */
export const companyLine = (p: ChangePayload): string =>
  `Company: ${[...new Set(p.docs.map((d) => d.company || companyName(null)))].join(", ") || companyName(null)}`;

export function changeSummary(p: ChangePayload, warnings: string[] = []): string {
  const plain = plainJobCard(p);
  const lines = plain ? plainLines(plain).map(oneLine) : changeLines(p, true);
  return (
    `${oneLine(plain ? p.title : plainText(p.title))}\n${companyLine(p)}\n` +
    lines.map((l) => `- ${l}`).join("\n") +
    (plain?.effects.length ? `\nWhen it is completed, Hookka also:\n${plain.effects.map((x) => `- ${x}`).join("\n")}` : "") +
    (!plain && p.notes?.length ? `\n${p.notes.map((n) => `Also: ${oneLine(plainText(n))}`).join("\n")}` : "") +
    (warnings.length ? `\n${warnings.map((w) => `Warning: ${oneLine(plainText(w))}`).join("\n")}` : "") +
    `\n${closingLine(p.tier)}`
  );
}

// ── I/O ─────────────────────────────────────────────────────────────────────

export type Reply = { status: number; body: unknown };
export type AuditEntry = { resource: string; resourceId: string; action: string; before: Obj; after: Obj };
export type ChangeDeps = {
  db: Db;
  /** A GET as the person (module gate, redaction, the route's own scope). */
  read: (path: string, query?: Obj) => Promise<Reply>;
  /** One armed in-process write as the person. */
  write: (actionId: string, req: { method: string; path: string; body: unknown; upload?: UploadSpec }) => Promise<Reply>;
  can: (resource: string, action: string) => Promise<boolean>;
  role: string;
  audit: (e: AuditEntry) => Promise<void>;
  /** The person's display name (a leave's approvedBy, as the ERP screen sets it). */
  userName?: string;
};

/** "sales-orders:update", "a:b|c:d" (any of), "gate:requireSuperAdmin" (the route decides) → the first one the person lacks. */
export async function missingRoutePermission(deps: Pick<ChangeDeps, "can" | "role">, route: CatalogRoute): Promise<string | null> {
  for (const p of route.permissions) {
    if (p.startsWith("gate:")) {
      if (p === "gate:requireSuperAdmin" && deps.role !== "SUPER_ADMIN") return "Super Admin";
      continue;
    }
    const any = p.split("|");
    let ok = false;
    for (const one of any) {
      const [r, a] = one.split(":");
      if (r && a && (await deps.can(r, a))) {
        ok = true;
        break;
      }
    }
    if (!ok) return any.join(" or ");
  }
  return null;
}

/** Read a document's fields NOW, as the person. */
export async function readFields(deps: ChangeDeps, d: DocWatch): Promise<{ ok: true; values: unknown[]; record?: Obj | null } | { ok: false; status: number; error: string }> {
  // A setting read by month / item / person has no id in its path (2026-12-22: valuation, board notes showed "(not shown to you)").
  if (!d.readPath) return { ok: true, values: d.fields.map(() => undefined) };
  const [rp, qs] = d.readPath.split("?");
  const r = qs ? await deps.read(rp, Object.fromEntries(new URLSearchParams(qs))) : await deps.read(rp);
  // A setting (no record id) whose read fails is shown without its before value, as before 2026-12-22, never refused for that alone.
  if (r.status !== 200 && !d.id && !d.pick) return { ok: true, values: d.fields.map(() => undefined) };
  if (r.status !== 200) return { ok: false, status: r.status, error: r.status === 403 ? "you are not allowed to open it" : r.status === 404 ? "it was not found" : "Hookka could not open it just now, so try again" };
  let doc = docOf(r.body);
  if (d.pick) {
    const rows = Array.isArray(obj(r.body).data) ? (obj(r.body).data as unknown[]) : Array.isArray(r.body) ? (r.body as unknown[]) : [];
    const want = Object.entries(d.pick);
    const row = rows.find((x) => isPlain(x) && want.every(([k, v]) => s(x[k]) === v));
    // Not in the list the person can read = not theirs to change (or not on its first page): refused, never guessed.
    if (!row) return { ok: false, status: 404, error: "it was not found in the list you can read" };
    doc = row as Obj;
  }
  return { ok: true, record: isPlain(doc) ? doc : null, values: d.fields.map((f) => (!f.get ? undefined : f.get === "@data" ? obj(r.body).data : getPath(f.get.startsWith("data[") ? r.body : doc, f.get))) };
}

/** Where the name behind an id is read, as the person (a failed read leaves the short id). */
const NAME_LISTS: [RegExp, string][] = [
  [/department/i, "/api/departments"], [/customer/i, "/api/customers"], [/supplier/i, "/api/suppliers"], [/worker|pic\d|employee/i, "/api/workers"],
  [/product/i, "/api/products"], [/user|assigned|salesperson/i, "/api/users"], [/driver/i, "/api/drivers"], [/lorry|lorries/i, "/api/lorries"],
];

async function namesFor(deps: ChangeDeps, d: DocWatch): Promise<Record<string, string>> {
  const wanted = new Map<string, Set<string>>();
  const walk = (key: string, v: unknown, depth: number) => {
    if (depth > 6) return;
    if (Array.isArray(v)) v.forEach((x) => walk(key, x, depth + 1));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Obj)) walk(k, x, depth + 1);
    else if (typeof v === "string" && ID_KEY.test(key) && v) {
      const list = NAME_LISTS.find(([re]) => re.test(key))?.[1];
      if (list) wanted.set(list, (wanted.get(list) ?? new Set()).add(v));
    }
  };
  for (const f of d.fields) {
    walk(keyOfField(f), f.before, 0);
    walk(keyOfField(f), f.intended, 0);
  }
  const names: Record<string, string> = {};
  for (const [path, ids] of wanted) {
    try {
      const r = await deps.read(path);
      const data = obj(r.body).data;
      const rows = Array.isArray(data) ? data : Array.isArray(r.body) ? (r.body as unknown[]) : [];
      for (const x of rows.map(obj)) {
        const id = s(x.id);
        const name = s(x.name) || s(x.displayName) || s(x.shortName) || s(x.code);
        if (ids.has(id) && name) names[id] = name;
      }
    } catch {
      /* the short id is shown instead */
    }
  }
  return names;
}

/** Display only: how the record is named, its company, names for ids, and the first line of a propose_change. */
/** The customer whose own options a settings path holds, or "" (also when it cannot be read: only the title is shorter). */
async function optionsCustomer(db: ChangeDeps["db"], path: string | undefined): Promise<string> {
  const id = /^variants-config:(.+)$/.exec(kvKeyOf(path ?? "") ?? "")?.[1];
  if (!id) return "";
  try {
    return s((await db.prepare("SELECT name FROM customers WHERE id = ?").bind(id).first<{ name: string }>())?.name);
  } catch {
    return "";
  }
}

async function describeDoc(deps: ChangeDeps, p: ChangePayload, d: DocWatch, record: Obj | null): Promise<void> {
  const body = d.createdBy ? obj(p.requests[d.createdBy.request]?.body) : null;
  const rec = record ?? body;
  const known = d.number && d.number !== d.id && !isRecordId(d.number) ? d.number : "";
  const named = recordName(rec);
  const who = d.createdBy ? named : known && named && !named.startsWith(known) && !known.startsWith(named) ? `${known} (${named})` : named || known || (d.id && !/^[[a-z_]*$/i.test(d.id) ? shortId(d.id) : "");
  const shop = await optionsCustomer(deps.db, d.readPath);
  if (shop || who) d.who = (shop || who).slice(0, 120);
  d.company = companyName(rec);
  const names = await namesFor(deps, d);
  if (Object.keys(names).length) d.names = names;
}

/** What else the change does (lib/mcp-also-happens.ts), read against the record as it is now; one line only once. */
function addEffects(p: ChangePayload, d: DocWatch, record: Obj | null): void {
  const own = p.requests.length === p.docs.length ? [p.requests[p.docs.indexOf(d)]] : p.docs.length === 1 ? p.requests : [];
  for (const r of own) {
    const hit = matchRoute(r.method, r.path);
    const fresh = hit ? alsoHappens(hit.route, r.body, record).filter((line) => !p.notes?.includes(line)) : [];
    if (fresh.length) p.notes = [...(p.notes ?? []), ...fresh];
  }
}

/** The record could not be read before a change: why, and what the person can do. */
function unreadableWords(d: DocWatch, status: number): string {
  const name = docName(d);
  const it = /^ID ending /.test(name) ? `this ${nounOf(d.resource)}` : name;
  if (status === 403) return `Your access does not cover ${it}, so the AI cannot change it for you. Ask a Super Admin if you need it.`;
  if (status === 404) return `${it.charAt(0).toUpperCase()}${it.slice(1)} was not found, or you may not open it. Check the number and ask the AI again.`;
  return `Hookka could not open ${it} just now. Nothing was changed. Try again in a few minutes.`;
}

/** propose: fill every field's value NOW (the person must be able to read the record — the scope check). */
export async function readBefore(deps: ChangeDeps, p: ChangePayload): Promise<string | null> {
  let firstRecord: Obj | null = null;
  for (const d of p.docs) {
    if (d.createdBy || !d.readPath) {
      addEffects(p, d, null);
      await describeDoc(deps, p, d, null);
      continue;
    }
    const r = await readFields(deps, d);
    if (!r.ok) return unreadableWords(d, r.status);
    if (d === p.docs[0]) firstRecord = r.record ?? null;
    d.fields.forEach((f, i) => {
      // get "" = shown only (a server-built before, e.g. the minutes a worker asked for), never read back.
      if (f.get) f.before = r.values[i];
    });
    addEffects(p, d, r.record ?? null);
    await describeDoc(deps, p, d, r.record ?? null);
  }
  // The first line of a propose_change names the record as it has just been read.
  if (p.generic && p.title === p.generic.title && p.docs[0]) {
    const d = p.docs[0];
    const who = d.who ?? (d.createdBy ? "" : docName(d));
    const req = p.requests[0];
    p.title = actionHeadline(p.generic.method, p.generic.path, p.module, who, p.generic.label, req.body, firstRecord, req.path) + ".";
    p.generic.title = p.title;
  }
  return null;
}

/**
 * Generic propose_change: one catalogued route, the body as given, the
 * document it changes read as the person, every body key shown before -> after.
 */
/** The job-card fields the production page writes one card at a time (PATCH /api/production-orders/:id with jobCardId). */
const JOB_CARD_KEYS = new Set(["distributedAt", "dueDate", "rackingNumber", "actualMinutes", "pic1Id", "pic2Id", "completedDate", "status"]);
/** The completion of a card: what the production page sends — a date with COMPLETED, or no date with WAITING. */
const CARD_STATUS = new Set(["COMPLETED", "WAITING"]);

/**
 * A job-card edit (Sent tick, due date, rack, people, minutes; owner 2026-12-22: the most used change of all, and
 * propose_change refused it): the card is found on the order, its own fields are shown before -> after and checked
 * again when it runs. A completion (or taking one off) moves WIP stock: it is high and its effects are listed
 * (owner 2026-12-22: "remove ... completiondate和PIC ... 补上completion").
 */
function jobCardEdit(order: Obj | null, body: Obj): { ok: true; keys: string[]; card: string; number: string; fields: DocField[]; completion?: "set" | "clear" } | { ok: false; error: string; status: number } {
  const id = s(body.jobCardId);
  const keys = Object.keys(body).filter((k) => k !== "jobCardId");
  const no = (error: string, status = 400) => ({ ok: false as const, error, status });
  // A completion goes as the production page sends it: a date with COMPLETED, or no date (null) with WAITING.
  let completion: "set" | "clear" | undefined;
  if ("completedDate" in body || "status" in body) {
    const date = body.completedDate;
    const st = body.status;
    if (st !== undefined && !CARD_STATUS.has(String(st))) return no('status can be "COMPLETED" (with completedDate) or "WAITING" (to take the completion off).');
    if (date === null || date === "") {
      if (st === "COMPLETED") return no("A completed card needs its completedDate.");
      body.completedDate = null;
      body.status = "WAITING";
      completion = "clear";
    } else if (date !== undefined) {
      if (typeof date !== "string" || !YMD_RE.test(date)) return no("completedDate must be a date YYYY-MM-DD, or null to take the completion off.");
      if (date > new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)) return no("A completion date cannot be in the future.");
      if (st === "WAITING") return no("A card with a completedDate is COMPLETED: send null to take the completion off.");
      body.status = "COMPLETED";
      completion = "set";
    } else if (st === "WAITING") {
      body.completedDate = null;
      completion = "clear";
    } else return no("To complete a card send completedDate (YYYY-MM-DD).");
  }
  keys.splice(0, keys.length, ...Object.keys(body).filter((k) => k !== "jobCardId"));
  const other = keys.filter((k) => !JOB_CARD_KEYS.has(k));
  if (other.length) return no(`With jobCardId only the card's own fields can be sent (${[...JOB_CARD_KEYS].join(", ")}), not "${other[0]}". Send the order's fields in another change.`);
  if (!keys.length) return no("Nothing to change: send the job card's field with jobCardId.");
  for (const [k, v] of Object.entries(body)) {
    if (k === "completedDate" || k === "status") continue;
    if (k === "actualMinutes" ? !(v === null || (typeof v === "number" && v >= 0)) : !(typeof v === "string" || (v === null && k !== "jobCardId"))) return no(`"${k}" has the wrong type.`);
  }
  const sent = body.distributedAt;
  if (typeof sent === "string" && sent && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(sent)) return no("distributedAt (Sent) is an ISO time such as 2026-12-22T01:00:00.000Z, or null to take it off.");
  if (typeof body.dueDate === "string" && body.dueDate && !YMD_RE.test(body.dueDate)) return no("dueDate must be a date YYYY-MM-DD.");
  if (!order) return no("The production order could not be read now, so the change cannot be checked.", 409);
  const cards = (Array.isArray(order.jobCards) ? order.jobCards : []).map(obj);
  const card = cards.find((x) => s(x.id) === id);
  if (!card) return no(`This production order has no job card ${id}. Its cards: ${cards.map((x) => `${s(x.departmentCode)} ${s(x.id)}`).join(", ") || "none"}.`, 404);
  const name: Record<string, string> = { distributedAt: "sent", dueDate: "due date", rackingNumber: "rack", actualMinutes: "actual minutes", pic1Id: "PIC 1", pic2Id: "PIC 2", completedDate: "completion date", status: "status" };
  return { ok: true, ...(completion ? { completion } : {}), keys: ["jobCardId", ...keys], card: id, number: `${s(order.poNo) || s(order.id)} ${s(card.departmentCode)}`, fields: keys.map((k) => ({ label: `${s(card.departmentCode)} ${name[k]}`, get: `jobCards[id=${id}].${k}`, intended: body[k], before: undefined })) };
}

/**
 * A customer code Hookka will refuse is told while the AI can still ask for another one, not after the person's
 * Approve (owner 2026-12-27: four tries with the code "CUSTOMER"). The route checks again. null = fine.
 */
export async function customerCodeError(read: ChangeDeps["read"], route: CatalogRoute, params: Record<string, string>, body: unknown): Promise<{ error: string; ai: Obj } | null> {
  const adds = route.method === "POST" && route.path === "/api/customers";
  if (!(adds || (route.method === "PUT" && route.path === "/api/customers/:id")) || !isPlain(body)) return null;
  const code = s(body.code).trim();
  // A Potential customer may wait for its code.
  if (!code && (!adds || s(body.customerStage ?? body.customer_stage).toUpperCase() === "POTENTIAL")) return null;
  const list = await read("/api/customers");
  const data = list.status === 200 ? obj(list.body).data : null;
  const rows = (Array.isArray(data) ? data : []).filter(isPlain);
  // An old code that stays as it is may keep its old form.
  if (rows.some((r) => s(r.id) === params.id && s(r.code) === code)) return null;
  const parsed = parseDebtorCode(code);
  const taken = rows.find((r) => s(r.code) === code && s(r.id) !== params.id);
  if (parsed.ok && !taken) return null;
  return {
    error: parsed.ok ? `The code ${code} already belongs to ${s(taken?.name)}. Choose another one.` : `${parsed.error} Example: 300-CASH.`,
    ai: { code: "Ask the person which code to use, then propose again.", codesInUse: rows.map((r) => s(r.code)).filter(Boolean).slice(0, 100) },
  };
}

export async function buildGenericChange(deps: ChangeDeps, args: Obj): Promise<{ ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number; ai?: Obj }> {
  const method = s(args.method).toUpperCase();
  let path = s(args.path).trim();
  try {
    if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
  } catch {
    /* keep as given */
  }
  if (method === "DELETE") return { ok: false, status: 403, error: NEVER_DELETES };
  if (!["POST", "PUT", "PATCH"].includes(method)) return { ok: false, status: 400, error: "method must be POST, PUT or PATCH (use erp_get to read; deleting is never possible through the AI connector)." };
  if (!path.startsWith("/api/")) return { ok: false, status: 400, error: "The AI did not say which record to change. Ask it to look the record up and try again.", ai: { path: "must be an ERP API path, e.g. /api/sales-orders/so-123/dates" } };
  if (path.split("?")[0].split("/").some((seg) => seg === ".." || seg === ".")) return { ok: false, status: 400, error: "path must not contain . or .. segments." };
  // A query string is never dropped silently: the ERP would run the real thing where the AI meant ?dryRun=1 (review 2026-12-15).
  if (path.includes("?") || path.includes("#")) return { ok: false, status: 400, error: "path must not carry a query string (?…): the AI connector sends the path only, so a ?dryRun or ?preview would be lost and the real change would run." };
  // An encoded colon is the same customer key; the path is sent on in its plain spelling only.
  path = path.replace(/^(\/api\/kv-config\/variants-config)%3A/i, "$1:");
  const hit = matchRoute(method, path.split("?")[0]);
  if (!hit) return { ok: false, status: 404, error: "Hookka has no such change. Ask the AI to look up the right one.", ai: { lookItUpWith: "list_endpoints or how_to" } };
  const route = hit.route;
  if (isDeleteRoute(method, route.path) || isDeleteRoute(method, path.split("?")[0])) return { ok: false, status: 403, error: NEVER_DELETES };
  if (route.tier === "never") return { ok: false, status: 403, error: NEVER_ALLOWED, ai: { why: route.reason } };
  const shaped = route.value && route.value.type !== "object";
  const body = args.body === undefined || args.body === null ? (shaped ? undefined : {}) : args.body;
  if (!shaped && (typeof body !== "object" || Array.isArray(body))) return { ok: false, status: 400, error: "The AI sent this change in a form Hookka cannot read. Ask it to try again.", ai: { body: "must be a JSON object" } };
  const req: ChangeRequest = { method, path: path.split("?")[0], body };
  const kvKey = route.via ? req.path.slice("/api/kv-config/".length) : "";
  // An invite token is never shown or logged as the record's id.
  const id = route.path.includes(":token") ? "[invite token]" : kvKey || (Object.values(hit.params)[0] ?? (route.beforePick && isPlain(body) ? Object.values(route.beforePick).map((v) => fillPick(v, hit.params, body)).join(" ") : ""));
  // ":id" from the path and "{key}" from the body (a month, a worker, a provider the edit names).
  const readPath = route.beforePath ? fillPick(route.beforePath, hit.params, body) : "";
  const warnings: string[] = [];
  let current: unknown = undefined;
  let currentDoc: Obj | null = null;
  // Any list in the body of an edit of an existing record (a create has nothing to drop).
  const editsRecord = method !== "POST" || route.path.includes(":");
  // Lines = a list of objects (a list of plain ids the read cannot show is not refused for that alone). An "own lines" route has its own check below.
  const linesBody = withoutMergeLists(route, body);
  // An empty list counts too (2026-12-22: "wipComponents": [] was offered as a normal change). An access list (revokes) may be emptied: it is listed.
  const hasLines = !isOwnLinesRoute(route) && editsRecord && isPlain(linesBody) && Object.entries(linesBody).some(([k, v]) => hasObjArray(v) || (hasEmptyList(v) && !route.revokes?.keys.includes(k)));
  const keysUnknown = !shaped && !!body && !route.bodyKeys.length && (method === "PUT" || method === "PATCH");
  // User management: the record before the change is what the access check and the summary compare against.
  const userAdmin = !!route.revokes || !!roleGranted(route, body) || reenablesUser(route, body, null);
  if (readPath && (shaped || kvKey || keysUnknown || hasLines || userAdmin || route.beforePick)) {
    const [rp0, qs0] = readPath.split("?");
    const cur = qs0 ? await deps.read(rp0, Object.fromEntries(new URLSearchParams(qs0))) : await deps.read(rp0);
    if (cur.status === 200) {
      current = obj(cur.body).data;
      currentDoc = docOf(cur.body);
      if (route.beforePick) {
        const want = Object.entries(route.beforePick).map(([k, v]) => [k, fillPick(v, hit.params, body)] as const);
        const rows = Array.isArray(current) ? current : [];
        currentDoc = (rows.find((x) => isPlain(x) && want.every(([k, v]) => s(x[k]) === v)) as Obj | undefined) ?? null;
        // Not on the list the person can read = not theirs to change: refused, never guessed.
        if (!currentDoc) return { ok: false, status: 404, error: NOT_FOUND };
        current = currentDoc;
      }
      // The scanner could not see the keys (the route hands its body to a helper): the record's own fields are the keys it can take.
      if (!shaped && keysUnknown && currentDoc) req.extraKeys = Object.keys(currentDoc).filter((k) => !BLOCKED_KEYS.has(k) && k !== "id");
    } else if (shaped || kvKey || hasLines || route.revokes || route.beforePick) return { ok: false, status: cur.status, error: `${route.label ?? "The record"} could not be checked just now, so the change cannot be proposed. Try again.` };
  }
  let card: Extract<ReturnType<typeof jobCardEdit>, { ok: true }> | null = null;
  if (route.path === "/api/production-orders/:id" && isPlain(body) && "jobCardId" in body) {
    const j = jobCardEdit(currentDoc, body);
    if (!j.ok) return j;
    card = j;
    req.extraKeys = j.keys;
  }
  const fence = changeRequestAllowed(req);
  if (!fence.ok) return { ok: false, status: 400, error: fence.error, ...(fence.ai ? { ai: fence.ai } : {}) };
  const removal = listRemovalError(route.value, current, body);
  if (removal) return { ok: false, status: 403, error: removal };
  const grant = await accessGrantError(deps, route, body, currentDoc);
  if (grant) return { ok: false, status: 403, error: grant };
  const code = await customerCodeError(deps.read, route, hit.params, body);
  if (code) return { ok: false, status: 400, ...code };
  const own = await ownLinesError(deps, route, hit.params, body);
  if (own) return { ok: false, status: 403, error: own };
  const state = await beforeStateError(deps, route, hit.params);
  if (state) return { ok: false, status: 403, error: state };
  if (hasLines) {
    const revocableKeys = new Set([...(route.revokes?.keys ?? []), ...(route.valueLists ?? [])]);
    const dropped = childDropError(currentDoc, isPlain(linesBody) ? Object.fromEntries(Object.entries(linesBody).filter(([k]) => !revocableKeys.has(k))) : linesBody);
    if (dropped) return { ok: false, status: 403, error: dropped };
  }
  const merged = mergeListsError(route, body);
  if (merged) return { ok: false, status: 403, error: merged };
  if (kvKey && !shaped && current !== null && current !== undefined && !isPlain(current)) return { ok: false, status: 409, error: `${route.label ?? kvKey} is not a settings object now — change it in the ERP.` };
  // A connector re-enable hands back the mailbox access its disable archived: list it (#1764 follow-up).
  const mailNotes: string[] = [];
  if (reenablesUser(route, body, currentDoc) && hit.params.id) {
    try {
      const { archivedGrantsPreview } = await import("./mail-provision");
      const list = await archivedGrantsPreview(deps.db, hit.params.id);
      const back = [...new Set(list.filter((g) => g.restore).map((g) => g.address))];
      const kept = list.filter((g) => !g.restore).map((g) => `${g.address} (${g.why})`);
      mailNotes.push(
        back.length
          ? `Re-enabling gives back access to these mailboxes: ${listWithMore(back)}.`
          : "Re-enabling gives back no shared mailbox access (none was kept when it was disabled through the AI connector).",
      );
      if (kept.length) mailNotes.push(`Not given back: ${listWithMore([...new Set(kept)])}.`);
    } catch {
      return { ok: false, status: 503, error: "The mailbox access this re-enable would give back could not be read now, so it cannot be shown — try again, or re-enable the account in the ERP." };
    }
  }
  const notes = [...userAdminNotes(route, body, currentDoc), ...mailNotes];
  const t = callTier(route, body);
  const doc: DocWatch = {
    resource: route.module,
    id: shaped || kvKey ? route.label ?? id : id,
    number: card ? card.number : shaped || kvKey ? route.label ?? id : id,
    ...(card ? { part: card.card } : {}),
    readPath,
    ...(route.beforePick ? { pick: Object.fromEntries(Object.entries(route.beforePick).map(([k, v]) => [k, fillPick(v, hit.params, body)])) } : {}),
    fields: card ? card.fields : shaped ? [{ label: route.label ?? "value", get: "@data", intended: body, before: undefined }] : Object.entries(obj(body)).map(([k, v]) => ({ label: k, get: route.beforeFields?.[k] ? fillPick(route.beforeFields[k], hit.params, body) : k, intended: v, before: undefined, ...(route.upsertLists?.[k]?.required?.[0] ? { upsertKey: route.upsertLists[k].required[0] } : {}) })),
  };
  if (method === "POST" && !route.path.includes(":")) {
    doc.createdBy = { request: 0, idAt: "id", numberAt: "id", readPath: "" };
  }
  if (!readPath && method !== "POST") warnings.push("This route has no read-back in the ERP, so the value before the change cannot be shown.");
  if (kvKey && !shaped) warnings.push("Only the fields listed change; the ERP keeps every other field of this setting as it is.");
  const added = route.value?.type === "list" && Array.isArray(current) && Array.isArray(body) ? body.filter((x) => !current.some((c) => JSON.stringify(c) === JSON.stringify(x))) : [];
  const payload: ChangePayload = {
    name: "propose_change",
    module: route.module,
    tier: card?.completion ? "high" : t.tier,
    requests: [req],
    docs: [doc],
    title: "",
    ...(card?.completion
      ? { notes: [card.completion === "set" ? "Completing a card moves WIP stock: the ERP adds it to this stage and takes it from the stage before, and may complete the order." : "Taking a completion off gives the WIP stock back: the ERP removes it from this stage and returns it to the stage before."] }
      : {}),
    ...(added.length || notes.length
      ? { notes: [...(added.length ? [`Adds: ${added.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ").slice(0, 400)}`] : []), ...notes] }
      : {}),
  };
  const idText = isRecordId(String(id)) ? shortId(String(id)) : "";
  payload.title = `${actionHeadline(method, route.path, route.module, card?.number || idText, route.label, body, currentDoc ?? null, req.path)}.`;
  payload.generic = { method, path: route.path, ...(route.label ? { label: route.label } : {}), title: payload.title };
  return { ok: true, payload, warnings };
}

/**
 * A beforePick value: ":id" from the path, "{code}" from the body (an edit that names its record in the body, such as
 * PUT /api/accounting/coa {code}). A body value that is not plain text picks nothing, so the change is refused.
 */
export function fillPick(pattern: string, params: Record<string, string>, body: unknown): string {
  const b = isPlain(body) ? body : {};
  return fillPath(pattern, params).replace(/\{(\w+)\}/g, (_m, k: string) => (typeof b[k] === "string" || typeof b[k] === "number" ? String(b[k]) : "\u0000"));
}

export function fillPath(pattern: string, params: Record<string, string>): string {
  return pattern.replace(/:(\w+)(\{[^}]+\})?/g, (_m, n: string) => params[n] ?? "");
}

/** The number a document is known by, from its GET reply. */
export function numberOf(body: unknown): string {
  const d = docOf(body);
  for (const k of ["companySOId", "doNo", "poNo", "caseNo", "grnNo", "invoiceNo", "code", "number", "name"]) if (s(d[k])) return s(d[k]);
  return s(d.id);
}

/** waits: nothing was saved because an earlier production step is still open. Not a failure: the change can go on waiting. */
export type ChangeOutcome = { ok: boolean; status: number; text: string; waits?: true };

/**
 * Which module switch a change needs NOW (#1778 review, defence in depth for
 * every change): the highest of its stored gate tier (an undo: the original
 * change's) and the tier of each call worked out again from the body that will
 * actually be sent — a status like CANCELLED / VOID, isActive false or a money
 * field is high whatever the stored tier says.
 */
export function switchTierOf(p: ChangePayload): Tier {
  let t: Tier = (p.gateTier ?? p.tier) === "high" ? "high" : "normal";
  for (const req of p.requests ?? []) {
    const hit = matchRoute(req.method, req.path);
    if (hit && callTier(hit.route, req.body).tier === "high") t = "high";
  }
  return t;
}

/**
 * confirm for kind "change": the module switches again → the record unchanged
 * since the proposal → for each request: the fence + the person's permission →
 * one armed write → read again → one audit row per document.
 */
export async function runChange(deps: ChangeDeps, cid: string, payload: ChangePayload): Promise<ChangeOutcome> {
  // A stored proposal can never carry a lower tier than its calls have now.
  for (const req of payload.requests ?? []) {
    const hit = matchRoute(req.method, req.path);
    if (hit && callTier(hit.route, req.body).tier === "high" && payload.tier !== "high") return { ok: false, status: 403, text: "Not done — this is a high-risk change and needs your Approve in Hookka. Ask the AI to propose it again." };
  }
  const off = await moduleAllowed(deps.db, payload.module, switchTierOf(payload));
  if (off) return { ok: false, status: 403, text: off };

  const revocable = new Set((payload.requests ?? []).flatMap((q) => matchRoute(q.method, q.path)?.route.revokes?.keys ?? []));
  const valueLists = new Set((payload.requests ?? []).flatMap((q) => matchRoute(q.method, q.path)?.route.valueLists ?? []));
  for (const d of payload.docs) {
    if (d.createdBy || !d.readPath) continue;
    const r = await readFields(deps, d);
    if (!r.ok) return { ok: false, status: r.status, text: `Not done — ${docName(d)} could not be checked: ${r.error}. Nothing was saved.` };
    const moved = d.fields.filter((f, i) => !!f.get && f.before !== undefined && !same(r.values[i], f.before));
    if (moved.length) {
      return { ok: false, status: 409, text: `Not done — ${docName(d)} was changed after you saw it (${moved.map((f) => `${fieldWords(f.label)}: was ${show(keyOfField(f), f.before, false, d.names)}, now ${show(keyOfField(f), r.values[d.fields.indexOf(f)], false, d.names)}`).join("; ")}). Nothing was saved. Ask the AI to read it again and propose the change again.` };
    }
    // A list of lines: every line there NOW must still be sent (none dropped).
    for (let i = 0; i < d.fields.length; i++) {
      const f = d.fields[i];
      if (!f.get || f.watch || !hasArray(f.intended) || f.get.includes(".") || f.get.includes("[") || f.get === "@data") continue;
      if (revocable.has(f.get)) continue; // an access list (permissions): taking one away is listed, not a deleted record
      if (valueLists.has(f.get)) continue; // one value replaced whole (a sofa combo's size groups), not records
      const dropped = childDropError({ [f.get]: r.values[i] }, { [f.get]: f.intended });
      if (dropped) return { ok: false, status: 403, text: `Not done — ${dropped}` };
    }
  }

  const done: { req: ChangeRequest; reply: Reply }[] = [];
  for (let i = 0; i < payload.requests.length; i++) {
    const req = payload.requests[i];
    const fence = changeRequestAllowed(req);
    if (!fence.ok) return finish(deps, cid, payload, done, { ok: false, status: 400, text: `Not done — the AI connector is not allowed to make this change. ${fence.error}` });
    const lacks = await missingRoutePermission(deps, fence.route);
    if (lacks) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — your account does not have permission to ${permissionWords(lacks)}. Ask a Super Admin for access.` });
    const acct = await companyAccountError(deps.read, req);
    if (acct) return finish(deps, cid, payload, done, { ok: false, status: 400, text: `Not done — ${acct}` });
    // Never more access than the person approving holds — checked again against the record now.
    if (fence.route.revokes || roleGranted(fence.route, req.body)) {
      const hitNow = matchRoute(req.method, req.path);
      const rp = fence.route.beforePath && hitNow ? fillPath(fence.route.beforePath, hitNow.params) : "";
      const now = rp ? await deps.read(rp) : null;
      if (fence.route.revokes && (!now || now.status !== 200)) return finish(deps, cid, payload, done, { ok: false, status: now?.status ?? 409, text: `Not done — ${fence.route.label ?? "the record"} could not be checked just now. Nothing was saved. Try again.` });
      const grant = await accessGrantError(deps, fence.route, req.body, now && now.status === 200 ? docOf(now.body) : null);
      if (grant) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — ${grant}` });
    }
    // An "own lines" route: every line there NOW must still be sent (checked again, just before the write).
    const own = await ownLinesError(deps, fence.route, matchRoute(req.method, req.path)?.params ?? {}, req.body);
    if (own) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — ${own}` });
    const mergedNow = mergeListsError(fence.route, req.body);
    if (mergedNow) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — ${mergedNow}` });
    const state = await beforeStateError(deps, fence.route, matchRoute(req.method, req.path)?.params ?? {});
    if (state) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — ${state}` });
    if (fence.route.value?.type === "list" && fence.route.beforePath) {
      // A list setting can only grow — checked again against what it holds NOW.
      const cur = await deps.read(req.path);
      if (cur.status !== 200) return finish(deps, cid, payload, done, { ok: false, status: cur.status, text: `Not done — ${fence.route.label ?? "the record"} could not be checked just now. Nothing was saved. Try again.` });
      const removal = listRemovalError(fence.route.value, obj(cur.body).data, req.body);
      if (removal) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — ${removal}` });
    }
    let reply: Reply;
    try {
      reply = await deps.write(i === 0 ? cid : `${cid}.${i}`, { method: req.method, path: req.path, body: req.body ?? undefined, ...(req.upload ? { upload: req.upload } : {}) });
    } catch (e) {
      reply = { status: 502, body: { error: e instanceof Error ? e.message : String(e) } };
    }
    if (reply.status < 200 || reply.status >= 300) {
      const b = obj(reply.body);
      const said = s(b.error) || s(b.message);
      // The order lock refuses before anything is written (gateJobCardSequence).
      if (!done.length && reply.status === 409 && s(b.code) === "UPSTREAM_INCOMPLETE") {
        return { ok: false, status: 409, waits: true, text: `Not saved yet — ${plainText(said).replace(/[.!]$/, "")}.` };
      }
      const why =
        reply.status === 403
          ? b.missingPermission
            ? `your account does not have permission to ${permissionWords(s(b.missingPermission))}. Ask a Super Admin for access`
            : `Hookka refused it${said && said !== "Forbidden" ? `: ${plainText(said)}` : ". Ask a Super Admin for access"}`
          : said
            ? `Hookka answered: ${plainText(said)}`
            : "Hookka could not save it. Try again; if it happens again, tell IT";
      return finish(deps, cid, payload, done, { ok: false, status: reply.status, text: `${done.length ? `Stopped at step ${i + 1} of ${payload.requests.length}` : "Not done"} — ${why.replace(/[.!]$/, "")}.` });
    }
    done.push({ req, reply });
  }
  return finish(deps, cid, payload, done, { ok: true, status: 200, text: "" });
}

/** Read every touched document again, write its audit row, and say what the ERP now holds. */
async function finish(deps: ChangeDeps, cid: string, p: ChangePayload, done: { req: ChangeRequest; reply: Reply }[], o: ChangeOutcome): Promise<ChangeOutcome> {
  if (!done.length) return o;
  const lines: string[] = [];
  for (const d of p.docs) {
    if (d.createdBy) {
      const made = done[d.createdBy.request];
      if (!made) continue;
      d.id = s(getPath(docOf(made.reply.body), d.createdBy.idAt));
      d.number = s(getPath(docOf(made.reply.body), d.createdBy.numberAt)) || d.id;
      d.readPath = d.id && d.createdBy.readPath ? d.createdBy.readPath.replace("{id}", d.id) : "";
    }
    const after = d.readPath ? await readFields(deps, d) : null;
    const before: Obj = {};
    const now: Obj = {};
    d.fields.forEach((f, i) => {
      before[f.label] = d.createdBy ? null : f.before === undefined ? null : f.before;
      const v = after && after.ok ? after.values[i] : undefined;
      now[f.label] = v === undefined ? (f.watch ? null : f.intended) : v;
      if (!f.watch && f.get && after && after.ok && v !== undefined && !same(v, f.intended)) lines.push(`${docName(d)} · ${fieldWords(f.label)}: Hookka now holds ${show(keyOfField(f), v, false, d.names)} (you asked for ${show(keyOfField(f), f.intended, false, d.names)}).`);
    });
    await deps
      .audit({
        resource: d.resource,
        resourceId: d.id || d.number || "(unknown)",
        action: d.createdBy ? "create" : "update",
        before,
        after: { ...now, via: "ai-connector", confirmationId: cid, tool: p.name, calls: done.map((x) => `${x.req.method} ${shownPath(x.req.path)}`) },
      })
      .catch(() => undefined);
  }
  if (!o.ok) return { ...o, text: `${o.text} ${done.length === 1 ? "The first step was" : `The first ${done.length} steps were`} saved before it stopped; check ${p.docs.map(docName).join(", ")}.` };
  const made = p.docs.filter((d) => d.createdBy && d.id).map((d) => (d.number && !isRecordId(d.number) ? d.number : d.who || shortId(d.id)));
  const text =
    `Done: ${plainText(p.title).replace(/\.$/, "")}.` +
    (made.length ? ` Created ${made.join(", ")}.` : "") +
    (lines.length ? `\n${lines.join("\n")}` : "") +
    (p.notes?.length ? `\n${p.notes.map(plainText).join("\n")}` : "") +
    "\nLogged in the change history under your name, via the AI connector.";
  return { ok: true, status: 200, text };
}
