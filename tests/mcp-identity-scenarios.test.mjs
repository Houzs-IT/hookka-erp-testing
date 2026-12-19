// AI connection -> approval, end to end, with rows shaped the way production
// returns them (BUG-2026-12-18-844). db-pg.ts camel-cases every column
// (column-rename-map.json first, then postgres.toCamel), and an unquoted alias
// comes back lower-cased by Postgres. The older fake db hands back snake_case,
// which is why the empty owner was never caught. Here every row read by the
// code under test goes through that same key mapping.
//
// Scenarios (owner 2026-12-18): the Hookka account signed in when ChatGPT or
// Claude is connected is the account the AI's changes belong to; the approval
// shows that account; that account, signed in to Hookka, sees it under Mine
// and can approve it; anyone else cannot. ZZTEST fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { fakeDb } from "./_mcp-fake-db.mjs";

const store = await import("../src/api/lib/mcp-store.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const ov = await import("../src/api/lib/mcp-approval-oversight.ts");

const renameMap = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
const snakeToCamel = Object.fromEntries(Object.entries(renameMap).map(([camel, snake]) => [snake, camel]));
const columnFrom = (col) => snakeToCamel[col] ?? postgres.toCamel(col);
const asProd = (row) => (row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [columnFrom(k), v])) : row);

const USERS = {
  "zz-violet": { role: "SUPER_ADMIN", displayName: "ZZTEST Violet", email: "zz-violet@zztest.invalid", isActive: 1 },
  "zz-staff": { role: "SALES", displayName: "ZZTEST Staff", email: "zz-staff@zztest.invalid", isActive: 1 },
  "zz-noaccess": { role: "SALES", displayName: "ZZTEST NoAccess", email: "zz-noaccess@zztest.invalid", isActive: 1 },
  "zz-lim": { role: "SUPER_ADMIN", displayName: "ZZTEST Lim", email: "zz-lim@zztest.invalid", isActive: 1 },
};

/** fakeDb for mcp_pending_actions, plus OAuth codes / tokens / users / mcp_access; every row read comes back production-shaped. */
function prodDb({ access = ["zz-staff"] } = {}) {
  const inner = fakeDb();
  const codes = new Map();
  const tokens = new Map();
  const granted = new Set(access);
  const wrap = (sql, innerStmt) => {
    const q = sql.replace(/\s+/g, " ").trim();
    let args = [];
    const own = () => {
      if (q.startsWith("INSERT INTO mcp_oauth_codes")) {
        const [code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at] = args;
        codes.set(code_hash, { client_id, user_id, redirect_uri, code_challenge, expires_at, used: 0 });
        return { kind: "run" };
      }
      if (q.startsWith("UPDATE mcp_oauth_codes SET used = 1")) {
        const [h, nowIso] = args;
        const c = codes.get(h);
        if (!c || c.used || c.expires_at <= nowIso) return { kind: "row", row: null };
        c.used = 1;
        return { kind: "row", row: { client_id: c.client_id, user_id: c.user_id, redirect_uri: c.redirect_uri, code_challenge: c.code_challenge } };
      }
      if (q.startsWith("INSERT INTO mcp_tokens")) {
        const [id, user_id, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at] = args;
        tokens.set(id, { id, user_id, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, revoked_at: null, last_used_at: null });
        return { kind: "run" };
      }
      if (q.includes("FROM mcp_tokens t JOIN users u")) {
        const [h, nowIso] = args;
        const t = [...tokens.values()].find((x) => x.access_hash === h && !x.revoked_at && x.access_expires_at > nowIso);
        const u = t && USERS[t.user_id];
        if (!t || !u) return { kind: "row", row: null };
        // Unquoted aliases: Postgres folds isActive / orgId to lower case.
        return { kind: "row", row: { token_id: t.id, user_id: t.user_id, client_id: t.client_id, last_used_at: t.last_used_at, role: u.role, isactive: u.isActive, orgid: "zz-org", display_name: u.displayName, email: u.email } };
      }
      if (q.startsWith("SELECT id, user_id, client_id FROM mcp_tokens WHERE refresh_hash")) {
        const [h, nowIso] = args;
        const t = [...tokens.values()].find((x) => x.refresh_hash === h && !x.revoked_at && x.refresh_expires_at > nowIso);
        return { kind: "row", row: t ? { id: t.id, user_id: t.user_id, client_id: t.client_id } : null };
      }
      if (q.startsWith("UPDATE mcp_tokens SET access_hash")) {
        const [access_hash, access_expires_at, refresh_hash, refresh_expires_at, id, oldRefresh] = args;
        const t = tokens.get(id);
        if (!t || t.refresh_hash !== oldRefresh || t.revoked_at) return { kind: "row", row: null };
        Object.assign(t, { access_hash, access_expires_at, refresh_hash, refresh_expires_at });
        return { kind: "row", row: { id } };
      }
      if (q.startsWith("UPDATE mcp_tokens SET last_used_at")) return { kind: "run" };
      if (q.startsWith("SELECT user_id FROM mcp_access WHERE user_id = ?")) return { kind: "row", row: granted.has(args[0]) ? { user_id: args[0] } : null };
      if (q.startsWith("SELECT id, user_id, summary, payload_json, awaiting_since, expires_at, used_at, cancelled_at, result_status, result_note FROM mcp_pending_actions WHERE awaiting_since IS NOT NULL AND awaiting_since >= ?")) {
        const rows = [...inner.rows.values()].filter((r) => r.awaiting_since && r.awaiting_since >= args[0]);
        return { kind: "rows", rows: rows.map((r) => ({ result_status: null, result_note: null, ...r })) };
      }
      if (q.startsWith("SELECT action_id, delegate_id, decision, ok FROM mcp_delegated_decisions")) return { kind: "rows", rows: [] };
      if (q.startsWith("CREATE") || q.startsWith("ALTER")) return { kind: "run" };
      return null;
    };
    const stmt = {
      bind(...a) {
        args = a;
        innerStmt.bind(...a);
        return stmt;
      },
      async run() {
        const o = own();
        return o ? {} : innerStmt.run();
      },
      async first() {
        const o = own();
        if (o) return asProd(o.row ?? null);
        return asProd(await innerStmt.first());
      },
      async all() {
        const o = own();
        if (o) return { results: o.rows ? o.rows.map(asProd) : o.row ? [asProd(o.row)] : [] };
        const r = await innerStmt.all();
        return { ...r, results: (r.results ?? []).map(asProd) };
      },
    };
    return stmt;
  };
  return {
    inner,
    prepare: (sql) => wrap(sql, inner.prepare(sql)),
    batch: (stmts) => inner.batch(stmts),
    exec: async () => ({}),
  };
}

/** What the Allow page does: the Hookka account signed in at consent gets the code, the AI app swaps it for tokens. */
async function connect(db, sessionUserId, clientId) {
  const code = await store.createCode(db, { clientId, userId: sessionUserId, redirectUri: "https://zztest.invalid/cb", codeChallenge: "zz" });
  const c = await store.consumeCode(db, code);
  assert.ok(c, "the code is accepted once");
  return store.issueTokens(db, c.userId, c.clientId);
}

/** What propose_* + confirm_action do for a high-risk change: store it as the token's person, then wait for their Approve. */
async function proposeHighRisk(db, id, now) {
  const p = await actions.createPendingAction(db, { tokenId: id.tokenId, userId: id.userId, kind: "change", payload: { tier: "high", module: "sales-orders", title: "ZZTEST change line prices", docs: [] }, summary: "HIGH-RISK change\nZZTEST" }, now);
  const moved = await actions.markAwaitingApproval(db, p.id, id.tokenId, id.userId, now + 1000);
  assert.equal(moved, true, "yes in the chat moves it to waiting for Approve");
  return p.id;
}

const everyone = (db, now) =>
  ov.everyoneApprovals({ db, nameOf: async (id) => USERS[id]?.displayName ?? "", loginOf: async (id) => USERS[id]?.email ?? "", now: () => now }, { userId: "zz-lim", role: "SUPER_ADMIN", viaAiToken: false });

const T0 = Date.now();

for (const [who, client] of [["zz-violet", "zz-chatgpt"], ["zz-staff", "zz-claude"]]) {
  test(`${who} connects ${client}: the AI runs as ${who}, and only ${who} sees and approves its change`, async () => {
    const db = prodDb();
    const tok = await connect(db, who, client);
    const id = await store.resolveAccessToken(db, tok.accessToken);
    assert.ok(id, "the token is accepted");
    assert.equal(id.userId, who, "the AI runs as the account signed in at Allow (was '' before the fix)");
    assert.equal(id.tokenId, tok.tokenId);
    assert.equal(id.clientId, client);
    assert.equal(id.name, USERS[who].displayName);

    const pid = await proposeHighRisk(db, id, T0);

    const mine = await actions.approvalsFor(db, who, T0 + 2000);
    assert.deepEqual(mine.map((r) => r.id), [pid], "it is under that account's Mine");
    assert.equal(await actions.waitingApprovalCount(db, who, T0 + 2000), 1, "the top-bar badge counts it");

    const all = await everyone(db, T0 + 2000);
    assert.ok(all.ok);
    const row = all.rows.find((r) => r.id === pid);
    assert.equal(row.ownerId, who, "the Everyone view names the account it belongs to");
    assert.equal(row.ownerName, USERS[who].displayName);
    assert.equal(row.ownerLogin, USERS[who].email);

    const other = "zz-lim";
    assert.deepEqual((await actions.approvalsFor(db, other, T0 + 2000)).map((r) => r.id), [], "someone else's Mine does not show it");
    assert.equal(await actions.claimApproval(db, pid, other, T0 + 2000), null, "someone else cannot approve it");
    assert.match(await actions.approvalRefusal(db, pid, other, T0 + 2000), /requested by someone else/);

    const claimed = await actions.claimApproval(db, pid, who, T0 + 3000);
    assert.ok(claimed, "the account signed in to Hookka approves it");
    assert.equal(await actions.claimApproval(db, pid, who, T0 + 4000), null, "an Approve is single use");
  });
}

test("a staff member without AI access cannot connect, so nothing is ever raised in their name", async () => {
  const db = prodDb();
  const tok = await connect(db, "zz-noaccess", "zz-chatgpt");
  assert.equal(await store.resolveAccessToken(db, tok.accessToken), null);
});

test("connected as one account, signed in to Hookka as another: the change goes to the connected account, and the Everyone view says which", async () => {
  const db = prodDb();
  const tok = await connect(db, "zz-staff", "zz-claude");
  const id = await store.resolveAccessToken(db, tok.accessToken);
  const pid = await proposeHighRisk(db, id, T0);
  assert.deepEqual((await actions.approvalsFor(db, "zz-violet", T0 + 2000)).map((r) => r.id), [], "not under the other account's Mine");
  const row = (await everyone(db, T0 + 2000)).rows.find((r) => r.id === pid);
  assert.equal(row.ownerName, "ZZTEST Staff");
  assert.equal(row.ownerLogin, "zz-staff@zztest.invalid");
});

test("the same person on ChatGPT and on Claude: both connections are that person, and either one's change waits for their Approve", async () => {
  const db = prodDb();
  const gpt = await store.resolveAccessToken(db, (await connect(db, "zz-violet", "zz-chatgpt")).accessToken);
  const cl = await store.resolveAccessToken(db, (await connect(db, "zz-violet", "zz-claude")).accessToken);
  assert.equal(gpt.userId, "zz-violet");
  assert.equal(cl.userId, "zz-violet");
  assert.notEqual(gpt.tokenId, cl.tokenId);
  const a = await proposeHighRisk(db, gpt, T0);
  const b = await proposeHighRisk(db, cl, T0);
  assert.deepEqual(new Set((await actions.approvalsFor(db, "zz-violet", T0 + 2000)).map((r) => r.id)), new Set([a, b]));
  assert.equal(await actions.markAwaitingApproval(db, a, cl.tokenId, cl.userId, T0 + 1500), false, "one app cannot confirm the other app's proposal");
});

test("after the access token is refreshed the AI still runs as the same account", async () => {
  const db = prodDb();
  const tok = await connect(db, "zz-staff", "zz-claude");
  const next = await store.refreshTokens(db, tok.refreshToken, "zz-claude");
  assert.ok(next);
  const id = await store.resolveAccessToken(db, next.accessToken);
  assert.equal(id.userId, "zz-staff");
  assert.equal(id.tokenId, tok.tokenId);
});

test("an approval left past its 60 minutes cannot be approved, and the reason says it expired", async () => {
  const db = prodDb();
  const id = await store.resolveAccessToken(db, (await connect(db, "zz-violet", "zz-chatgpt")).accessToken);
  const pid = await proposeHighRisk(db, id, T0);
  const late = T0 + 1000 + actions.APPROVAL_TTL_MS + 1000;
  assert.equal(await actions.claimApproval(db, pid, "zz-violet", late), null);
  assert.match(await actions.approvalRefusal(db, pid, "zz-violet", late), /expired/);
});
