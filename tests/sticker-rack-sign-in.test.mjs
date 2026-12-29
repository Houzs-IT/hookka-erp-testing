// The page a packing sticker's QR opens (/p/<token>): anyone holding it may read,
// setting or clearing the rack needs a sign-in and is recorded. Real route and
// sign-in gate over SQLite; made-up data only.
import { englishOnScreen, missingLangs } from "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: route } = await imp("src/api/routes/public-rack-write.ts");
const { authMiddleware } = await imp("src/api/lib/auth-middleware.ts");
const { sessionRowKey } = await imp("src/api/lib/session-token-hash.ts");

const DDL = `
CREATE TABLE rack_locations (id TEXT, rack TEXT, status TEXT, position INTEGER, reserved INTEGER, productCode TEXT);
CREATE TABLE production_orders (id TEXT, poNo TEXT, productName TEXT, productCode TEXT, sizeLabel TEXT, salesOrderNo TEXT, salesOrderId TEXT, consignmentOrderId TEXT, rackingNumber TEXT, updated_at TEXT, status TEXT);
CREATE TABLE job_cards (id TEXT, productionOrderId TEXT, departmentCode TEXT, wipLabel TEXT, rackingNumber TEXT, qr_token TEXT);
CREATE TABLE piece_pics (id INTEGER PRIMARY KEY, jobCardId TEXT, pieceNo INTEGER, racking_number TEXT);
CREATE TABLE rack_items (id INTEGER PRIMARY KEY AUTOINCREMENT, rackLocationId TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, sizeLabel TEXT, customerName TEXT, qty INTEGER, stockedInDate TEXT, notes TEXT);
CREATE TABLE stock_movements (id TEXT, type TEXT, rackLocationId TEXT, rackLabel TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, quantity INTEGER, reason TEXT, performedBy TEXT, created_at TEXT);
CREATE TABLE workers (id TEXT, empNo TEXT, name TEXT, status TEXT, resignedAt TEXT);
CREATE TABLE worker_tokens (token TEXT PRIMARY KEY, workerId TEXT, issuedAt INTEGER, expires_at INTEGER);
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER, displayName TEXT);
CREATE TABLE user_sessions (token TEXT PRIMARY KEY, userId TEXT, createdAt TEXT, expiresAt TEXT, last_seen_at TEXT);
`;
const TOKEN = "a".repeat(64);

async function world() {
  const far = Date.now() + 30 * 86400000;
  const user = (id, role) => ({ id, email: `${id}@example.test`, role, orgId: "hookka", isActive: 1, displayName: `ZZ ${id}` });
  const d = sqliteD1(DDL, {
    rack_locations: [{ id: "r1", rack: "A1", position: 1 }, { id: "r2", rack: "A2", position: 2 }],
    production_orders: [{ id: "po1", poNo: "PO-1", productName: "Frame", salesOrderNo: "SO-1", status: "PENDING" }],
    job_cards: [{ id: "jc1", productionOrderId: "po1", departmentCode: "PACKING", wipLabel: "Divan", qr_token: TOKEN }],
    workers: [{ id: "w1", empNo: "EMP-001", name: "ZZ Worker", status: "ACTIVE" }],
    worker_tokens: [{ token: "worker-token", workerId: "w1", issuedAt: Date.now(), expires_at: far }],
    users: [user("boss", "SUPER_ADMIN"), user("seller", "SALES")],
    user_sessions: await Promise.all(
      ["boss", "seller"].map(async (id) => ({ token: await sessionRowKey(`${id}-session`), userId: id, expiresAt: new Date(far).toISOString() })),
    ),
  });
  // to_jsonb is Postgres; SQLite gets the same answer spelled its own way.
  const DB = d.postgres ? d.DB : {
    ...d.DB,
    prepare: (sql) => d.DB.prepare(sql
      .replace("(to_jsonb(u) ->> 'must_change_password') AS must_change", "NULL AS mustChange")
      .replace("(to_jsonb(s) ->> 'fixed_end') AS fixed_end", "NULL AS fixedEnd")),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.route("/api/public/rack-write", route);
  const call = async (path, headers = {}, body) => {
    const res = await app.request(
      `/api/public/rack-write/${TOKEN}${path}`,
      body ? { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) } : { headers },
      {},
      { waitUntil() {}, passThroughOnException() {} },
    );
    return { status: res.status, body: await res.json() };
  };
  const set = (headers, rackingNumber) => call("/rack", headers, { rackingNumber });
  const moves = () => d.all("SELECT type, rackLabel AS rack, performedBy AS who FROM stock_movements ORDER BY rowid").map((m) => `${m.type} ${m.rack} ${m.who}`);
  const rack = () => d.all("SELECT rackingNumber AS r FROM job_cards")[0].r;
  return { d, call, set, moves, rack };
}

const office = (who) => ({ cookie: `hookka_session=${who}-session; hookka_csrf=t`, "x-csrf-token": "t" });
const worker = (token = "worker-token") => ({ "x-worker-token": token });

test("without a sign-in the rack cannot be set or cleared; it can still be read", needsSqlite, async () => {
  const w = await world();
  w.d.sqlite.exec("UPDATE job_cards SET rackingNumber = 'A1'");
  for (const headers of [{}, worker("made-up"), worker(""), { authorization: "Bearer made-up" }, office("gone")]) {
    for (const value of ["A2", ""]) {
      const r = await w.set(headers, value);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.equal(r.body.code, "SIGN_IN_REQUIRED", JSON.stringify(headers));
    }
  }
  assert.equal(w.rack(), "A1");
  assert.deepEqual(w.moves(), []);
  const read = await w.call("");
  assert.equal(read.status, 200);
  assert.equal(read.body.data.rackingNumber, "A1");
  assert.equal(read.body.signedInAs, null);
});

test("a worker sets, moves and clears the rack, and each change names them", needsSqlite, async () => {
  const w = await world();
  assert.equal((await w.call("", worker())).body.signedInAs, "ZZ Worker");
  for (const value of ["A1", "A2", "A2", ""]) assert.equal((await w.set(worker(), value)).status, 200);
  assert.equal(w.rack(), null);
  assert.deepEqual(w.moves(), ["STOCK_IN A1 ZZ Worker", "TRANSFER A2 ZZ Worker", "STOCK_OUT A2 ZZ Worker"]);
});

test("an office account needs the warehouse permission and the CSRF echo", needsSqlite, async () => {
  const w = await world();
  const seller = await w.set(office("seller"), "A1");
  assert.equal(seller.status, 403);
  assert.equal(seller.body.code, "NO_PERMISSION");
  assert.equal((await w.call("", office("seller"))).body.noPermission, true);
  assert.equal((await w.set({ cookie: "hookka_session=boss-session" }, "A1")).status, 403);
  assert.deepEqual(w.moves(), []);
  assert.equal((await w.set(office("boss"), "A1")).status, 200);
  assert.deepEqual(w.moves(), ["STOCK_IN A1 ZZ boss"]);
});

test("the sticker page has its words in four languages and comes back to the sticker", () => {
  const src = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");
  const page = src("src/pages/sticker-rack.tsx");
  const ids = [...new Set([...page.matchAll(/"((?:sticker|rack|scan|common)\.[a-zA-Z]+)"/g)].map((m) => m[1]))];
  assert.ok(ids.length > 12, `${ids.length}`);
  for (const id of [...ids, "login.networkBusy"]) assert.deepEqual(missingLangs(id), [], id);
  assert.deepEqual(englishOnScreen(page), []);
  assert.match(page, /useScanSignIn\(`\/p\/\$\{token \?\? ""\}\$\{window\.location\.search\}`\)/);
});
