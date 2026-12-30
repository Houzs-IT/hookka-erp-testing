// ---------------------------------------------------------------------------
// audit-rbac.mjs — does every API endpoint actually check permissions?
//
// The role definitions, the sidebar filtering and the route guards all only
// matter if the API refuses the request. This walks every route file, finds
// every handler, and reports the ones with no permission gate in the body.
//
// It reads the real PUBLIC_PREFIXES list from lib/auth-middleware.ts, so a
// route that is deliberately public (QR scan pages, the worker portal login)
// is reported as PUBLIC rather than as a hole.
//
// Report only — reads files, writes nothing, touches no database.
//
// USAGE
//   node audit-rbac.mjs            # summary + the ungated list
//   node audit-rbac.mjs --all      # also list every gated route
//
// LIMITS, stated plainly: this is a text scan, not a type-checker. A guard
// applied through a shared helper, a router-level app.use(), or a wrapper this
// script does not recognise will be reported as ungated. Treat the output as a
// REVIEW LIST, not a verdict — every line needs a human look before it counts
// as a finding. Under-reporting is the dangerous direction, so the matcher is
// deliberately generous about what counts as a guard.
// ---------------------------------------------------------------------------
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";

const ROOT = "src/api/routes";
const MW = "src/api/lib/auth-middleware.ts";
const ALL = process.argv.includes("--all");

// Anything that counts as "this handler checks something".
const GUARDS = [
  // secret-gated machine endpoints (cron beats, signed webhooks)
  /CRON_SECRET/, /SHEETS_SYNC_SECRET/, /constantTimeEqual\s*\(/,
  /x-cron-secret/i, /verifySignature\s*\(/, /hmac/i,
  /requirePermission\s*\(/,
  /requireSuperAdmin\s*\(/,
  /requireAdmin\s*\(/,
  /requireAnyRead\s*\(/,
  /requireAnyPermission\s*\(/,
  /hasPermission\s*\(/,
  /hasAnyRead\s*\(/,
  /resolveWorkerToken\s*\(/,
  /\bsameKey\s*\(/, // server-to-server key (connect-login.ts)
  /\breportSnapshot\s*\(/,
  /\bsendOriginal\s*\(/,
  // requirePermission(read), or a role whose dashboard tab map reads it (rbac.ts)
  /requireReadOrDashboardTab\s*\(/,
  /requireFinance\w*\s*\(/,
  /requireRole\s*\(/,
  /requireAuth\s*\(/,
  /assertPermission\s*\(/,
  /canAccess\s*\(/,
  /requireOrg\w*\s*\(/,
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

// --- the deliberately-public prefixes ---------------------------------------
let publicPrefixes = [];
let publicPaths = [];
try {
  const mw = readFileSync(MW, "utf8");
  const list = (name) => {
    const block = mw.match(new RegExp(`const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\n\\]`));
    return block ? [...block[1].replace(/^\s*\/\/.*$/gm, "").matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]) : [];
  };
  publicPrefixes = list("PUBLIC_PREFIXES");
  publicPaths = list("PUBLIC_PATHS");
} catch {
  console.warn("!! could not read PUBLIC_PREFIXES — public routes will show as ungated\n");
}

// --- open to any signed-in person (or to the protocol) on purpose -------------
// "METHOD file path": why. A new route is not added here without that reason;
// an entry whose route is gone or has since gained a check is reported as stale.
const OPEN_ON_PURPOSE = {
  "GET meetings.ts /bootstrap": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /calendar": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /mine": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /unread-count": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /meetings/:id": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /meetings/:id/files/:fid": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /notifications/read": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /meet-link": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /meetings": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "PATCH meetings.ts /meetings/:id": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /meetings/:id/:act{cancel|start|end}": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /meetings/:id/files": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "GET meetings.ts /links": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /links": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "PATCH meetings.ts /links/:id": "meetings are for every signed-in person; the hub is told who is asking and limits each to their own",
  "POST meetings.ts /rooms": "refused in the handler without Manage meeting rooms",
  "PATCH meetings.ts /rooms/:id": "refused in the handler without Manage meeting rooms",
  "GET meetings.ts /log": "refused in the handler without Manage meeting rooms",
  "POST mcp-admin.ts /me/approvals/:id/approve": "only the person's own waiting change, never an AI app; their rights are checked when it runs",
  "POST mcp-admin.ts /me/approvals/:id/continue": "only the person's own approved change, never an AI app; their rights are checked when it runs",
  "POST mcp.ts /": "needs the AI app's own access token; each tool runs with that person's rights",
  "POST assistant.ts /actions/:id/:decision": "only the card's own person, once; the tool checks their right again",
  "POST assistant.ts /chat": "every signed-in person may chat; each tool checks its own right, data tools are owner-only",
  "GET datagrid-layouts.ts /": "column layouts only: the company default, print, shared ones and the caller's own",
  "POST datagrid-layouts.ts /shared": "anyone may share a named column layout under their own name",
  "PUT datagrid-layouts.ts /shared/:id": "only the person who made it, or an administrator",
  "DELETE datagrid-layouts.ts /shared/:id": "only the person who made it, or an administrator",
  "GET departments.ts /": "department names and order, used by screens in every area",
  "GET fg-units.ts /:id": "the page behind a unit's QR code; a reduced view without sign-in",
  "GET it-support.ts /tickets": "every login reports problems and reads its own; the reporter comes from the session",
  "GET it-support.ts /unread-count": "own tickets only",
  "GET shell.ts /badges": "the signed-in person's own badge numbers; each count inside keeps its own route's rule (mail-center:read for mail)",
  "GET it-support.ts /tickets/:code": "own tickets only, scoped by the hub to the caller",
  "GET it-support.ts /attachments/:id": "own tickets only, scoped by the hub to the caller",
  "POST it-support.ts /tickets": "every login may report a problem",
  "GET it-support.ts /account-removal": "own open request only, scoped by the hub to the caller",
  "POST it-support.ts /account-removal": "every login may ask for its own account to be removed; the person comes from the session",
  "GET worker-account-removal.ts /": "worker token checked by the /api/worker middleware; own open request only",
  "POST worker-account-removal.ts /": "worker token checked by the /api/worker middleware; asks only for that worker's own account",
  "POST it-support.ts /tickets/:code/replies": "own tickets only",
  "POST it-support.ts /tickets/:code/confirm": "own tickets only",
  "GET kpi.ts /me": "the caller's own card",
  "GET mcp-admin.ts /me/weekly-report": "one report for everyone signed in; the fuller text is for Super Admins",
  "GET mcp.ts /oauth/authorize": "sign-in screen of the AI connector; checks the session itself",
  "POST mcp.ts /oauth/register": "AI app registration, required by the protocol; grants nothing",
  "POST mcp.ts /oauth/approve": "checks session, form token and connector access itself",
  "POST mcp.ts /oauth/token": "exchanges a one-time code with its proof key",
  "GET mcp.ts /": "answers that the method is not supported",
  "DELETE mcp.ts /": "answers that the method is not supported",
  "GET meetings.ts /status": "says only whether meetings is set up",
  "GET presence.ts /": "who else is editing the record on screen, on every edit screen",
  "GET push.ts /vapid-public-key": "a public key",
};

// --- the extent of one top-level statement -----------------------------------
// From `from` to the next line that starts a new top-level statement. Brace
// counting stopped at the first `{...}` in a path or a signature.
function bodyAfter(src, from) {
  const next = /\n(?![\s})\]])/g;
  next.lastIndex = from;
  const m = next.exec(src);
  return src.slice(from, m ? m.index : src.length);
}

const isGuarded = (body, helpers) =>
  GUARDS.some((g) => g.test(body)) ||
  [...body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].some((m) => helpers.has(m[1]));

// Functions that themselves check something, so a handler that calls one is
// guarded: from lib, and (per file) from the route file itself.
// Only a function named as a gate counts: one that merely looks something up
// about rights inside a larger job does not guard the route that calls it.
const GATE_NAME = /^(require|has|can|assert|check|deny|guard|gate|may|authori[sz]e|allow|verify|is[A-Z])|(Gate|Guard|Denied|Access)$/;

function guardHelpers(sources, known = new Set()) {
  const fns = [];
  for (const src of sources) {
    for (const m of src.matchAll(/^(?:export )?(?:async )?function (\w+)|^(?:export )?const (\w+) = (?:async )?\(/gm)) {
      const body = bodyAfter(src, m.index);
      fns.push([m[1] ?? m[2], body.slice(body.indexOf("("))]);
    }
  }
  const helpers = new Set(known);
  for (let added = true; added; ) {
    added = false;
    for (const [name, body] of fns) {
      if (GATE_NAME.test(name) && !helpers.has(name) && isGuarded(body, helpers)) { helpers.add(name); added = true; }
    }
  }
  return helpers;
}

// The signed-in person's own rows only: the query is keyed on who is asking.
const ownRecordOnly = (body, path) =>
  /get\s*(?:as[^)]*\))?\(\s*["']userId["']|\b(userIdOf|callerId|uid|userScope|currentUserId)\s*\(/.test(body) &&
  (/\b(user_id|userId|created_by|createdBy|owner_id|ownerId)\s*=\s*\?|\b(userScope|listOwn\w*|revokeOther\w*|revokeOwn\w*)\s*\(/.test(body) ||
    /^\/me(\/|$)/.test(path));

const libHelpers = guardHelpers(walk("src/api/lib").map((f) => readFileSync(f, "utf8")));

const files = walk(ROOT).sort();
const rows = [];

for (const file of files) {
  const src = readFileSync(file, "utf8");
  const rel = relative(".", file).replace(/\\/g, "/");
  const helpers = guardHelpers([src], libHelpers);
  // router-level middleware counts for every route in the file
  // Router-level middleware counts for every route in the file. Match the
  // WHOLE app.use body, not just its first line: admin-health.ts gates all 23
  // of its handlers with an inline `role !== "SUPER_ADMIN"` check, which the
  // first version of this script missed entirely.
  let fileWide = false;
  const useRe = /app\.use\s*\(/g;
  let um;
  while ((um = useRe.exec(src)) !== null) {
    const b = bodyAfter(src, um.index);
    if (/userRole|SUPER_ADMIN|require[A-Z]|forbidden|401|403/.test(b)) { fileWide = true; break; }
  }

  const re = /\bapp\.(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`\n]*)["'`]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const [, method, path] = m;
    const line = src.slice(0, m.index).split("\n").length;
    const body = bodyAfter(src, m.index);
    // A deprecated stub that answers 410 is not an endpoint.
    const deprecated = /\b410\b/.test(body) && /deprecat/i.test(src);
    const gated = fileWide || deprecated || isGuarded(body, helpers);
    const own = !gated && ownRecordOnly(body, path);
    const mount = rel.replace(/^src\/api\/routes\//, "").replace(/\.ts$/, "");
    const full = ("/api/" + mount + path).replace(/\/+$/, "").replace(/\/\//g, "/");
    // Endpoints that MUST run before a session exists, by definition.
    const preAuth = /^(auth|auth-totp|auth-oauth)$/.test(mount) ||
                    /^\/(login|logout|forgot-password|reset-password|accept-invite|verify-invite)/.test(path);
    const isPublic = preAuth || publicPaths.includes(full) || publicPrefixes.some((p) => full.startsWith(p)) || /public/i.test(mount);
    const key = `${method.toUpperCase()} ${mount}.ts ${path}`;
    rows.push({ key, file: rel, line, method: method.toUpperCase(), path, full, gated, own, isPublic,
                mutating: method !== "get" });
  }
}

const pub = rows.filter((r) => r.isPublic);
const gated = rows.filter((r) => !r.isPublic && r.gated);
const own = rows.filter((r) => !r.isPublic && r.own);
const unchecked = rows.filter((r) => !r.isPublic && !r.gated && !r.own);
const onPurpose = unchecked.filter((r) => r.key in OPEN_ON_PURPOSE);
const open = unchecked.filter((r) => !(r.key in OPEN_ON_PURPOSE));
const stale = Object.keys(OPEN_ON_PURPOSE).filter((k) => !onPurpose.some((r) => r.key === k));
const openWrite = open.filter((r) => r.mutating);
const openRead = open.filter((r) => !r.mutating);

const out = [];
const say = (s = "") => { out.push(s); console.log(s); };

say("");
say("=".repeat(74));
say("RBAC ENFORCEMENT AUDIT — does the API refuse the request?");
say("=".repeat(74));
say(`  files scanned     ${files.length}`);
say(`  handlers found    ${rows.length}`);
say(`  with a guard      ${gated.length}`);
say(`  own records only  ${own.length}   (keyed on the signed-in person; --all lists them)`);
say(`  deliberately open ${pub.length}   (PUBLIC_PREFIXES, public-* files, pre-auth endpoints)`);
say(`  open on purpose   ${onPurpose.length}   (each with its reason in this script; --all lists them)`);
say(`  stale reasons     ${stale.length}${stale.length ? "   " + stale.join(", ") : ""}`);
say(`  NO GUARD FOUND    ${open.length}   -> ${openWrite.length} write, ${openRead.length} read`);
say("");

if (openWrite.length) {
  say("-".repeat(74));
  say(`WRITE endpoints with no guard  (${openWrite.length}) — check these first`);
  say("-".repeat(74));
  for (const r of openWrite) say(`  ${r.method.padEnd(6)} ${r.full.padEnd(52)} ${r.file}:${r.line}`);
  say("");
}
if (openRead.length) {
  say("-".repeat(74));
  say(`READ endpoints with no guard  (${openRead.length})`);
  say("-".repeat(74));
  for (const r of openRead) say(`  ${r.method.padEnd(6)} ${r.full.padEnd(52)} ${r.file}:${r.line}`);
  say("");
}

// worst files first — where the gaps cluster
const byFile = {};
for (const r of open) byFile[r.file] = (byFile[r.file] || 0) + 1;
const worst = Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 12);
if (worst.length) {
  say("-".repeat(74));
  say("Files with the most ungated handlers");
  say("-".repeat(74));
  for (const [f, n] of worst) say(`  ${String(n).padStart(3)}  ${f}`);
  say("");
}

if (ALL) {
  say("-".repeat(74));
  say("Gated (for reference)");
  say("-".repeat(74));
  for (const r of gated) say(`  ${r.method.padEnd(6)} ${r.full}`);
  say("");
  say("Open on purpose");
  for (const r of onPurpose) say(`  ${r.method.padEnd(6)} ${r.full}  -- ${OPEN_ON_PURPOSE[r.key]}`);
  say("");
  say("Own records only");
  for (const r of own) say(`  ${r.method.padEnd(6)} ${r.full}`);
  say("");
}

say("  Every line above is a REVIEW ITEM, not a confirmed hole — open the file");
say("  at the line given before calling it a finding.");
say("");
say("  NOTE: many of these are org-scoped via getOrgId() but NOT permission-");
say("  scoped. getOrgId answers \"which company\", not \"is this person allowed\".");
say("  A handler with only getOrgId is readable by every logged-in account.");
say("");

const dest = join(tmpdir(), "hookka-rbac-audit.txt");
writeFileSync(dest, out.join("\n"), "utf8");
say(`  Full report: ${dest}`);
say("");
