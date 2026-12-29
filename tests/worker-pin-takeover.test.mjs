// The last 4 digits of a phone are known to colleagues, and they reset a PIN
// (owner's decision). So guessing them locks for a day, a reset signs out every
// device and tells the office, sign-in does not say which employee numbers
// exist, and changing the number takes the PIN. Real handlers over SQLite;
// made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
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
const { default: auth } = await imp("src/api/routes/worker-auth.ts");
const { default: portal } = await imp("src/api/routes/worker.ts");
const { clearWorkerSignInBlock } = await imp("src/api/lib/rate-limit.ts");
const { hashPin } = await imp("src/api/lib/auth-utils.ts");

const DDL = `
CREATE TABLE workers (id TEXT PRIMARY KEY, empNo TEXT, name TEXT, departmentId TEXT, departmentCode TEXT, departmentCodes TEXT, categories TEXT, position TEXT, phone TEXT, status TEXT, resignedAt TEXT, nationality TEXT, basicSalarySen INTEGER, workingHoursPerDay REAL, workingDaysPerMonth INTEGER, otMultiplier REAL);
CREATE TABLE worker_pins (workerId TEXT PRIMARY KEY, pin TEXT, updatedAt TEXT, must_reset INTEGER);
CREATE TABLE worker_tokens (token TEXT PRIMARY KEY, workerId TEXT, issuedAt INTEGER, expires_at INTEGER);
CREATE TABLE login_failures (account_key TEXT PRIMARY KEY, window_start TEXT, failures INTEGER);
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER, displayName TEXT);
CREATE TABLE org_reporting (person_key TEXT, manager_key TEXT);
CREATE TABLE notifications (id TEXT, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER, link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
`;

const person = (id, empNo) => ({ id, empNo, name: `ZZTEST ${id}`, departmentCode: "FAB_CUT", phone: "012-000 6789", status: "ACTIVE" });

async function world() {
  const db = sqliteD1(DDL, {
    workers: [person("w1", "EMP-001"), person("w2", "EMP-002")],
    worker_pins: [{ workerId: "w1", pin: await hashPin("123456"), must_reset: 0 }],
    users: [{ id: "boss", email: "boss@example.test", role: "SUPER_ADMIN", isActive: 1 }],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    await next();
  });
  app.route("/api/worker-auth", auth);
  app.route("/api/worker", portal);
  app.post("/unlock", async (c) => {
    await clearWorkerSignInBlock(c, "EMP-002");
    return c.json({});
  });
  const call = async (path, body, { ip = "203.0.113.1", method = "POST", token } = {}) => {
    const res = await app.request(
      path,
      { method, headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...(token ? { "x-worker-token": token } : {}) }, body: JSON.stringify(body ?? {}) },
      {},
    );
    return { status: res.status, body: await res.json() };
  };
  return { db, call };
}

test("a forgotten PIN is reset with the phone digits, which signs out every device and tells the office", needsSqlite, async () => {
  const w = await world();
  const signIn = (pin) => w.call("/api/worker-auth/login", { empNo: "EMP-001", pin });
  await signIn("123456");
  const r = await w.call("/api/worker-auth/reset-pin", { empNo: "EMP-001", phoneLast4: "6789", newPin: "999999" });
  assert.equal(r.body.success, true);
  assert.equal(w.db.all("SELECT token FROM worker_tokens").length, 0);
  assert.match(w.db.all("SELECT message FROM notifications")[0].message, /ZZTEST w1 \(EMP-001\) set a new worker app PIN/);
  assert.equal((await signIn("123456")).status, 401);
  assert.equal((await signIn("999999")).body.success, true);
});

test("five wrong digits on the reset step lock it, and the PIN stays", needsSqlite, async () => {
  const w = await world();
  const before = w.db.all("SELECT pin FROM worker_pins")[0].pin;
  const reset = (phoneLast4) => w.call("/api/worker-auth/reset-pin", { empNo: "EMP-001", phoneLast4, newPin: "999999" });
  for (let i = 0; i < 5; i++) assert.equal((await reset("0000")).status, 401);
  assert.equal((await reset("6789")).status, 429);
  assert.equal(w.db.all("SELECT pin FROM worker_pins")[0].pin, before);
});

test("five wrong phone digits lock the number for a day, from any connection, and the office is told once", needsSqlite, async (t) => {
  const w = await world();
  const setup = (phoneLast4, ip) => w.call("/api/worker-auth/login", { empNo: "EMP-002", firstTimePin: "111111", phoneLast4 }, { ip });
  for (let i = 0; i < 5; i++) assert.equal((await setup("0000", `198.51.100.${i}`)).status, 401);
  assert.equal((await setup("6789", "198.51.100.9")).status, 429, "the right digits are refused too");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 23 * 3600_000 });
  assert.equal((await setup("6789")).status, 429, "still locked 23 hours on");
  assert.equal(w.db.all("SELECT message FROM notifications").length, 1);
  await w.call("/unlock");
  assert.equal((await setup("6789")).body.success, true, "the office lifts it");
});

test("an unknown employee number is answered like a known one", needsSqlite, async () => {
  const w = await world();
  const ask = async (path, body) => {
    const r = await w.call(path, body);
    assert.notEqual(r.body.error, "Not authenticated");
    return [r.status, r.body.error];
  };
  for (const body of [{ pin: "000000" }, { firstTimePin: "111111", phoneLast4: "0000" }]) {
    const known = body.pin ? "EMP-001" : "EMP-002";
    assert.deepEqual(await ask("/api/worker-auth/login", { empNo: "EMP-999", ...body }), await ask("/api/worker-auth/login", { empNo: known, ...body }));
  }
  const reset = { phoneLast4: "0000", newPin: "111111" };
  assert.deepEqual(await ask("/api/worker-auth/reset-pin", { empNo: "EMP-998", ...reset }), await ask("/api/worker-auth/reset-pin", { empNo: "EMP-001", ...reset }));
});

test("changing the phone number takes the current PIN, and a wrong one does not sign the app out", needsSqlite, async () => {
  const w = await world();
  const token = (await w.call("/api/worker-auth/login", { empNo: "EMP-001", pin: "123456" })).body.token;
  const patch = (body) => w.call("/api/worker/profile", body, { method: "PATCH", token });
  const phone = () => w.db.all("SELECT phone FROM workers WHERE id = 'w1'")[0].phone;
  for (const body of [{ phone: "011-111 1111" }, { phone: "011-111 1111", pin: "000000" }]) {
    assert.equal((await patch(body)).status, 403);
    assert.equal(phone(), "012-000 6789");
  }
  assert.equal((await patch({ phone: "011-111 1111", pin: "123456" })).body.success, true);
  assert.equal(phone(), "011-111 1111");
});

// Twenty set-ups or resets from one network in 15 minutes: nobody typed anything
// wrong, so the answer must not say so.
test("a full network is told it is the network, on set-up and on reset", needsSqlite, async () => {
  const busy = "Too many PIN set-ups from this network. Wait 15 minutes or ask the office.";
  const setup = (w, i) => w.call("/api/worker-auth/login", { empNo: `EMP-${100 + i}`, firstTimePin: "111111", phoneLast4: "6789" });
  const reset = (w, i) => w.call("/api/worker-auth/reset-pin", { empNo: `EMP-${100 + i}`, phoneLast4: "6789", newPin: "999999" });
  for (const ask of [setup, reset]) {
    const w = await world();
    for (let i = 0; i < 20; i++) assert.equal((await ask(w, i)).status, 401);
    const r = await ask(w, 20);
    assert.equal(r.status, 429);
    assert.equal(r.body.error, busy);
  }
});
