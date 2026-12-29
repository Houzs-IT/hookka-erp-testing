// The page a rack's QR opens: anyone may read the rack, stocking in needs a
// signed-in person, who is recorded. The real route behind the real sign-in
// check, over SQLite. Made-up data only.
import { englishOnScreen, missingLangs } from "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: route } = await imp("src/api/routes/public-rack-qr.ts");
const { authMiddleware } = await imp("src/api/lib/auth-middleware.ts");
const { sessionRowKey } = await imp("src/api/lib/session-token-hash.ts");

const DDL = `
CREATE TABLE rack_locations (id TEXT, rack TEXT, status TEXT, position TEXT, reserved INTEGER DEFAULT 0, productCode TEXT);
CREATE TABLE production_orders (id TEXT, poNo TEXT, productName TEXT, productCode TEXT, sizeLabel TEXT, salesOrderNo TEXT, customerName TEXT, customerPOId TEXT);
CREATE TABLE job_cards (id TEXT, productionOrderId TEXT, wipLabel TEXT, rackingNumber TEXT, updated_at TEXT);
CREATE TABLE rack_items (id INTEGER PRIMARY KEY AUTOINCREMENT, rackLocationId TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, sizeLabel TEXT, customerName TEXT, qty INTEGER, stockedInDate TEXT, notes TEXT);
CREATE TABLE stock_movements (id TEXT, type TEXT, rackLocationId TEXT, rackLabel TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, quantity INTEGER, reason TEXT, performedBy TEXT, created_at TEXT);
CREATE TABLE workers (id TEXT, empNo TEXT, name TEXT, status TEXT, resignedAt TEXT);
CREATE TABLE worker_tokens (token TEXT PRIMARY KEY, workerId TEXT, issuedAt INTEGER, expires_at INTEGER);
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER, displayName TEXT);
CREATE TABLE user_sessions (token TEXT PRIMARY KEY, userId TEXT, createdAt TEXT, expiresAt TEXT, last_seen_at TEXT);
`;

async function world(busy = false) {
  const far = Date.now() + 30 * 86400000;
  const user = (id, role) => ({ id, email: `${id}@example.test`, role, orgId: "hookka", isActive: 1, displayName: `ZZ ${id}` });
  const d = sqliteD1(DDL, {
    rack_locations: [{ id: "r1", rack: "A1" }],
    workers: [{ id: "w1", empNo: "EMP-001", name: "ZZ Worker", status: "ACTIVE" }],
    worker_tokens: [{ token: "worker-token", workerId: "w1", issuedAt: Date.now(), expires_at: far }],
    users: [user("boss", "SUPER_ADMIN"), user("seller", "SALES"), user("other", "SALES")],
    user_sessions: await Promise.all(
      ["boss", "seller", "other"].map(async (id) => ({ token: await sessionRowKey(`${id}-session`), userId: id, expiresAt: new Date(far).toISOString() })),
    ),
  });
  // to_jsonb is Postgres; SQLite gets the same answer spelled its own way.
  const DB = d.postgres ? d.DB : {
    ...d.DB,
    prepare: (sql) => d.DB.prepare(sql
      .replace("(to_jsonb(u) ->> 'must_change_password') AS must_change", "NULL AS mustChange")
      .replace("(to_jsonb(s) ->> 'fixed_end') AS fixed_end", "NULL AS fixedEnd")),
  };
  const ask = DB.prepare;
  const noAnswer = () => Promise.reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
  if (busy) DB.prepare = (sql) => (/role_permissions|user_permission/i.test(sql) ? { bind: () => ({ all: noAnswer, first: noAnswer }), all: noAnswer, first: noAnswer } : ask(sql));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.route("/api/public/rack-qr", route);
  const call = async (path, headers = {}, body) => {
    const res = await app.request(
      `/api/public/rack-qr/${path}`,
      body ? { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) } : { headers },
      {},
      { waitUntil() {}, passThroughOnException() {} },
    );
    return { status: res.status, body: await res.json() };
  };
  const stockIn = (headers) => call("r1/stock-in", headers, { items: [{ description: "Loose piece" }] });
  const written = () => d.all("SELECT performedBy FROM stock_movements").map((r) => r.performedBy);
  const racked = () => d.all("SELECT COUNT(*) AS n FROM rack_items")[0].n;
  return { d, call, stockIn, written, racked };
}

const office = (who) => ({ cookie: `hookka_session=${who}-session; hookka_csrf=t`, "x-csrf-token": "t" });
const worker = (token = "worker-token") => ({ "x-worker-token": token });

test("without a sign-in nothing is stocked in; the rack can still be read", needsSqlite, async () => {
  const w = await world();
  for (const headers of [{}, worker("made-up"), worker(""), { authorization: "Bearer made-up" }]) {
    const r = await w.stockIn(headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(r.body.code, "SIGN_IN_REQUIRED", JSON.stringify(headers));
  }
  assert.equal(w.racked(), 0);
  assert.deepEqual(w.written(), []);
  const read = await w.call("r1");
  assert.equal(read.status, 200);
  assert.equal(read.body.signedInAs, null);
  assert.equal((await w.call("r1/item?code=HKITEM%3ALoose")).status, 200);
});

test("a worker app session stocks in and is recorded; a leaver is refused", needsSqlite, async () => {
  const w = await world();
  assert.equal((await w.call("r1", worker())).body.signedInAs, "ZZ Worker");
  assert.equal((await w.stockIn(worker())).status, 200);
  assert.deepEqual(w.written(), ["ZZ Worker"]);
  w.d.sqlite.exec("UPDATE workers SET status = 'INACTIVE'");
  const r = await w.stockIn(worker());
  assert.equal(r.body.code, "SIGN_IN_REQUIRED");
  assert.equal(r.status, 403, "not 401: the app would send the worker to the office sign-in");
  assert.equal(w.racked(), 1);
});

test("an office session needs the warehouse permission, the CSRF echo, and is recorded", needsSqlite, async () => {
  const w = await world();
  const seller = await w.stockIn(office("seller"));
  assert.equal(seller.status, 403);
  assert.equal(seller.body.code, "NO_PERMISSION");
  assert.equal((await w.call("r1", office("seller"))).body.noPermission, true);
  assert.equal((await w.stockIn({ cookie: "hookka_session=boss-session" })).status, 403);
  assert.equal(w.racked(), 0);
  assert.equal((await w.call("r1", office("boss"))).body.signedInAs, "ZZ boss");
  assert.equal((await w.stockIn(office("boss"))).status, 200);
  assert.deepEqual(w.written(), ["ZZ boss"]);
});

test("a database that does not answer about the rights is busy, not a refusal", needsSqlite, async () => {
  const w = await world(true);
  for (const r of [await w.stockIn(office("other")), await w.call("r1", office("other"))]) {
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.notEqual(r.body.code, "NO_PERMISSION");
    assert.match(r.body.error, /Try again|try again/);
  }
  assert.equal(w.racked(), 0);
  assert.equal((await w.stockIn(worker())).status, 200, "a worker's own sign-in does not ask for office rights");
});

// The app's fetch wrapper leaves the page on a 401, so an office session that
// ends while the list is being scanned must not answer one.
test("an office session that ended mid-scan is asked to sign in, not refused as Unauthorized", needsSqlite, async () => {
  const w = await world();
  w.d.sqlite.exec("UPDATE user_sessions SET expiresAt = '2000-01-01T00:00:00.000Z'");
  for (const headers of [office("boss"), office("gone")]) {
    const r = await w.stockIn(headers);
    assert.equal(r.status, 403, headers.cookie);
    assert.equal(r.body.code, "SIGN_IN_REQUIRED", headers.cookie);
  }
  assert.equal(w.racked(), 0);
});

test("the screen says what to do in all four languages, and sign-in comes back to the rack", () => {
  const src = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");
  // The card, the signed-in line and the way back are shared with the sticker page.
  const page = src("src/pages/rack-scan.tsx") + src("src/components/scan-sign-in.tsx");
  const ids = [...new Set([...page.matchAll(/"((?:rack|scan|home|common)\.[a-zA-Z]+)"/g)].map((m) => m[1]))];
  assert.ok(ids.length > 20, `${ids.length}`);
  assert.deepEqual(englishOnScreen(src("src/pages/rack-scan.tsx")), []);
  for (const id of ids) assert.deepEqual(missingLangs(id), [], id);
  assert.match(page, /useScanSignIn\(`\/r\/\$\{openId \?\? rackId/);
  assert.match(src("src/lib/scan-session.ts"), /\?next=\$\{encodeURIComponent\(returnTo\)\}/);
  assert.match(src("src/pages/worker/login.tsx"), /navigate\(next && \/\^\\\/\[rp\]\\\/\/\.test\(next\) \? next : "\/worker"/);
});
