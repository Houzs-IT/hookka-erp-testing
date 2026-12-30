// ---------------------------------------------------------------------------
// entity-audit.test.mjs — the audit trail (owner 2026-12-13): every watched
// write leaves ONE journal row per document with the actor, the server clock
// and the changed fields only (old -> new).
//
//   1. changedFields keeps changed fields only, hides photo bytes and noise.
//   2. diffTracked groups a PO and its job cards / piece slots into one entry.
//   3. Through the real hooks (registerEntityAudit on a Hono app with an
//      in-memory DB): a DO PUT by a signed-in user, a worker-app scan on a
//      production order, an attendance punch, a payslip regeneration and the
//      driver's QR link each write one row with actor + diff; a no-op writes
//      nothing.
//   4. emitAudit "update" rows keep the changed fields only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const diff = await load("src/api/lib/audit-diff.ts");
const hooks = await load("src/api/lib/entity-audit-routes.ts");
const audit = await load("src/api/lib/audit.ts");

// ---- in-memory tables + a SQL dispatcher (pattern match, not an engine) ----
function makeDb(t) {
  const inserts = [];
  const by = (table, col, v) => (t[table] ?? []).filter((r) => String(r[col]) === String(v));
  const answer = (sql, b) => {
    if (/INSERT INTO audit_events/i.test(sql)) {
      inserts.push({ sql, bind: b });
      return [];
    }
    if (/FROM production_orders WHERE id = \?/.test(sql)) return by("production_orders", "id", b[0]);
    if (/FROM piece_pics WHERE jobCardId IN/.test(sql)) {
      const cards = by("job_cards", "productionOrderId", b[0]).map((r) => r.id);
      return (t.piece_pics ?? []).filter((p) => cards.includes(p.jobCardId));
    }
    if (/SELECT \* FROM job_cards WHERE productionOrderId = \?/.test(sql)) return by("job_cards", "productionOrderId", b[0]);
    if (/SELECT productionOrderId FROM job_cards WHERE id = \?/.test(sql)) return by("job_cards", "id", b[0]);
    if (/FROM delivery_orders WHERE id = \?/.test(sql)) return by("delivery_orders", "id", b[0]);
    if (/FROM delivery_orders WHERE qrtoken = \?/.test(sql)) return by("delivery_orders", "qrtoken", b[0]);
    if (/FROM packing_lists WHERE qrtoken/.test(sql)) return [];
    if (/FROM delivery_order_items WHERE deliveryOrderId = \?/.test(sql)) return by("delivery_order_items", "deliveryOrderId", b[0]);
    if (/FROM delivery_pod_photos WHERE do_id = \?/.test(sql)) return [{ n: by("delivery_pod_photos", "do_id", b[0]).length }];
    if (/FROM attendance_records WHERE employeeId = \? AND date IN/.test(sql)) return by("attendance_records", "employeeId", b[0]).filter((r) => b.slice(1).includes(r.date));
    if (/FROM working_hour_entries WHERE workerId = \? AND date IN/.test(sql)) return by("working_hour_entries", "workerId", b[0]).filter((r) => b.slice(1).includes(r.date));
    if (/FROM payroll_hour_deductions WHERE workerId = \? AND date IN/.test(sql)) return [];
    if (/FROM payslips WHERE period = \?/.test(sql)) return by("payslips", "period", b[0]);
    if (/FROM worker_tokens t JOIN workers w/.test(sql)) return (t.worker_tokens ?? []).filter((x) => b.includes(x.token)).map((x) => ({ workerId: x.workerId, status: "ACTIVE", resignedAt: null }));
    if (/SELECT name, empNo FROM workers WHERE id = \?/.test(sql)) return by("workers", "id", b[0]);
    throw new Error(`unexpected SQL: ${sql}`);
  };
  const DB = {
    prepare(sql) {
      let b = [];
      const s = {
        bind: (...v) => ((b = v), s),
        // Fresh copies, as a real database returns: a later write must not reach an earlier read.
        all: async () => ({ results: answer(sql, b).map((r) => ({ ...r })) }),
        first: async () => {
          const r = answer(sql, b)[0];
          return r ? { ...r } : null;
        },
        run: async () => (answer(sql, b), { meta: { changes: 1 }, success: true }),
      };
      return s;
    },
  };
  return { DB, inserts };
}

function makeApp(t, { userId = null, role = "ADMIN" } = {}) {
  const { DB, inserts } = makeDb(t);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    if (userId) {
      c.set("userId", userId);
      c.set("userRole", role);
    }
    c.set("orgId", "hookka");
    await next();
  });
  hooks.registerEntityAudit(app);
  return { app, inserts };
}

const row = (ins) => {
  const [id, actorUserId, actorName, actorRole, resource, resourceId, action, beforeJson, afterJson, source, , , orgId] = ins.bind;
  return { id, actorUserId, actorName, actorRole, resource, resourceId, action, before: beforeJson && JSON.parse(beforeJson), after: afterJson && JSON.parse(afterJson), source, orgId, sql: ins.sql };
};
const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("changedFields keeps changed fields only; photos become a marker; noise is skipped", () => {
  const d = diff.changedFields(
    { status: "DRAFT", driverName: "Ali", updatedAt: "a", photo: null, qty: 2 },
    { status: "DELIVERED", driverName: "Ali", updatedAt: "b", photo: "data:image/jpeg;base64,AAAA", qty: 2 },
  );
  assert.deepEqual(d, { before: { status: "DRAFT", photo: null }, after: { status: "DELIVERED", photo: "[photo]" } });
});

test("changedFields: a change inside a long field or between two photos is kept", () => {
  const long = (c) => c.repeat(1200);
  assert.deepEqual(diff.changedFields({ note: long("a") }, { note: long("b") }), {
    before: { note: "[1200 characters]" },
    after: { note: "[1200 characters] (changed)" },
  });
  assert.deepEqual(diff.changedFields({ photo: "data:image/png;base64,AAAA" }, { photo: "data:image/png;base64,BBBB" }), {
    before: { photo: "[photo]" },
    after: { photo: "[photo] (changed)" },
  });
  assert.deepEqual(diff.changedFields({ note: long("a"), remark: null }, { note: long("a") }), { before: {}, after: {} });
});

test("diffTracked: a PO and its job cards / piece slots make ONE entry, children prefixed by their label", () => {
  const before = [
    { key: "po", group: "po-1", label: null, fields: { status: "PENDING" } },
    { key: "jc:1", group: "po-1", label: "FAB_CUT", fields: { status: "PENDING", pic1Name: null } },
  ];
  const after = [
    { key: "po", group: "po-1", label: null, fields: { status: "IN_PROGRESS" } },
    { key: "jc:1", group: "po-1", label: "FAB_CUT", fields: { status: "COMPLETED", pic1Name: "Ali" } },
    { key: "piece:1:1", group: "po-1", label: "FAB_CUT piece 1", fields: { pic1Name: "Ali", completedAt: "t" }, createFields: ["pic1Name", "completedAt"] },
  ];
  const [ch, ...rest] = diff.diffTracked("production-orders", before, after, "scan");
  assert.equal(rest.length, 0);
  assert.equal(ch.action, "scan");
  assert.deepEqual(ch.before, { status: "PENDING", "FAB_CUT.status": "PENDING", "FAB_CUT.pic1Name": null, "FAB_CUT piece 1.pic1Name": null, "FAB_CUT piece 1.completedAt": null });
  assert.deepEqual(ch.after, { status: "IN_PROGRESS", "FAB_CUT.status": "COMPLETED", "FAB_CUT.pic1Name": "Ali", "FAB_CUT piece 1.pic1Name": "Ali", "FAB_CUT piece 1.completedAt": "t" });
  assert.deepEqual(diff.diffTracked("production-orders", after, after), [], "nothing changed, nothing logged");
  const created = diff.diffTracked("delivery-orders", [], [{ key: "do", group: "do-1", label: null, fields: { doNo: "DO-1", status: "DRAFT", remarks: null } }]);
  assert.equal(created[0].action, "create");
  assert.deepEqual(created[0].after, { doNo: "DO-1", status: "DRAFT" });
});

test("DO PUT by a signed-in user: one row, the user, status + driver old -> new, POD count", async () => {
  const t = {
    delivery_orders: [{ id: "do-1", doNo: "DO-2612-001", status: "LOADED", driverName: "Ali", updatedAt: "x" }],
    delivery_order_items: [{ id: "li-1", deliveryOrderId: "do-1", poNo: "SO-2611-011-01", quantity: 1 }],
    delivery_pod_photos: [],
  };
  const { app, inserts } = makeApp(t, { userId: "u-siti" });
  app.put("/api/delivery-orders/:id", (c) => {
    Object.assign(t.delivery_orders[0], { status: "DELIVERED", driverName: "Ben", updatedAt: "y" });
    t.delivery_pod_photos.push({ do_id: "do-1" });
    return c.json({ success: true });
  });
  const res = await app.request("/api/delivery-orders/do-1", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(inserts.length, 1, "exactly one journal row");
  const r = row(inserts[0]);
  assert.equal(r.resource, "delivery-orders");
  assert.equal(r.resourceId, "do-1");
  assert.equal(r.action, "update");
  assert.equal(r.actorUserId, "u-siti");
  assert.match(r.sql, /\(SELECT displayName FROM users WHERE id = \? LIMIT 1\)/, "the name is the user's own, read on the server");
  assert.doesNotMatch(r.sql, /\bts\b/, "the time is the database clock, never a client value");
  assert.equal(r.orgId, "hookka");
  assert.deepEqual(r.before, { status: "LOADED", driverName: "Ali", podPhotoCount: 0 });
  assert.deepEqual(r.after, { status: "DELIVERED", driverName: "Ben", podPhotoCount: 1 });
});

test("a refused / no-op write leaves no row", async () => {
  const t = { delivery_orders: [{ id: "do-1", status: "LOADED" }], delivery_order_items: [], delivery_pod_photos: [] };
  const { app, inserts } = makeApp(t, { userId: "u-1" });
  app.put("/api/delivery-orders/:id", (c) => c.json({ success: false }, 409));
  await app.request("/api/delivery-orders/do-1", { method: "PUT", body: "{}" });
  assert.equal(inserts.length, 0);
});

test("worker-app scan on a production order: actor is the worker behind the token, job card + piece changes", async () => {
  const t = {
    production_orders: [{ id: "po-1", poNo: "SO-2611-011-01", status: "PENDING" }],
    job_cards: [{ id: "jc-1", productionOrderId: "po-1", departmentCode: "FAB_CUT", status: "PENDING", pic1Name: null }],
    piece_pics: [],
    worker_tokens: [{ token: "tok-ali", workerId: "w-ali" }],
    workers: [{ id: "w-ali", name: "Ali", empNo: "W012" }],
  };
  const { app, inserts } = makeApp(t);
  app.post("/api/production-orders/:id/scan-complete-dept", (c) => {
    Object.assign(t.job_cards[0], { status: "COMPLETED", pic1Name: "Ali" });
    t.piece_pics.push({ id: 1, jobCardId: "jc-1", pieceNo: 1, pic1Name: "Ali", completedAt: "2026-12-13T02:00:00Z" });
    t.production_orders[0].status = "IN_PROGRESS";
    return c.json({ success: true });
  });
  await app.request("/api/production-orders/po-1/scan-complete-dept", { ...json({ workerId: "w-ali" }), headers: { "content-type": "application/json", "x-worker-token": "tok-ali" } });
  assert.equal(inserts.length, 1);
  const r = row(inserts[0]);
  assert.equal(r.resource, "production-orders");
  assert.equal(r.resourceId, "po-1");
  assert.equal(r.action, "scan");
  assert.equal(r.source, "scan");
  assert.equal(r.actorUserId, "worker:w-ali");
  assert.equal(r.actorName, "Ali (W012), worker app");
  assert.equal(r.actorRole, "WORKER");
  assert.equal(r.after["FAB_CUT.status"], "COMPLETED");
  assert.equal(r.before["FAB_CUT.status"], "PENDING");
  assert.equal(r.after["FAB_CUT piece 1.pic1Name"], "Ali");
  assert.equal(r.after.status, "IN_PROGRESS");
});

test("driver QR link (no login): actor names the link, every DO it moves is journaled", async () => {
  const t = { delivery_orders: [{ id: "do-9", qrtoken: "abcdefgh123456", status: "DISPATCHED" }], delivery_order_items: [], delivery_pod_photos: [] };
  const { app, inserts } = makeApp(t);
  app.post("/api/public/do-qr/:token/advance", (c) => {
    t.delivery_orders[0].status = "DELIVERED";
    return c.json({ success: true });
  });
  await app.request("/api/public/do-qr/abcdefgh123456/advance", json({ action: "DELIVER" }));
  assert.equal(inserts.length, 1);
  const r = row(inserts[0]);
  assert.equal(r.actorUserId, null);
  assert.equal(r.actorName, "Driver QR link, no login (token ...123456)");
  assert.equal(r.action, "driver-scan");
  assert.deepEqual([r.before.status, r.after.status], ["DISPATCHED", "DELIVERED"]);
});

test("attendance punch by the office: logged under the worker, the date as the label", async () => {
  const t = { attendance_records: [], working_hour_entries: [] };
  const { app, inserts } = makeApp(t, { userId: "u-hr" });
  app.post("/api/attendance", (c) => {
    t.attendance_records.push({ id: "att-1", employeeId: "w-ali", date: "2026-12-12", clockIn: "08:01", clockOut: null, status: "PRESENT" });
    return c.json({ success: true });
  });
  await app.request("/api/attendance", json({ employeeId: "w-ali", date: "2026-12-12", action: "CLOCK_IN" }));
  assert.equal(inserts.length, 1);
  const r = row(inserts[0]);
  assert.equal(r.resource, "attendance");
  assert.equal(r.resourceId, "w-ali");
  assert.equal(r.action, "clock_in");
  assert.equal(r.actorUserId, "u-hr");
  assert.deepEqual(r.after, { "2026-12-12.clockIn": "08:01", "2026-12-12.status": "PRESENT" });
});

test("payslip regeneration: one row per worker whose payslip changed, net pay old -> new", async () => {
  const t = {
    payslips: [
      { id: "ps-1", employeeId: "w-ali", period: "2026-11", netPaySen: 150000, status: "DRAFT" },
      { id: "ps-2", employeeId: "w-bob", period: "2026-11", netPaySen: 120000, status: "DRAFT" },
    ],
  };
  const { app, inserts } = makeApp(t, { userId: "u-hr" });
  app.post("/api/payslips", (c) => {
    t.payslips = [
      { id: "ps-3", employeeId: "w-ali", period: "2026-11", netPaySen: 155000, status: "DRAFT" },
      { id: "ps-4", employeeId: "w-bob", period: "2026-11", netPaySen: 120000, status: "DRAFT" },
    ];
    return c.json({ success: true });
  });
  await app.request("/api/payslips", json({ period: "2026-11", regenerate: true }));
  assert.equal(inserts.length, 1, "only Ali's payslip changed (a regenerated row id is not a change)");
  const r = row(inserts[0]);
  assert.equal(r.resource, "payslips");
  assert.equal(r.resourceId, "w-ali");
  assert.equal(r.action, "generate");
  assert.deepEqual(r.before, { "2026-11 payslip.netPaySen": 150000 });
  assert.deepEqual(r.after, { "2026-11 payslip.netPaySen": 155000 });
});

test("emitAudit: an update keeps the changed fields only; other actions are stored as given", () => {
  assert.deepEqual(
    audit.storedSnapshots({ resource: "workers", resourceId: "w", action: "update", before: { name: "Ali", basicSalarySen: 1, updatedAt: "a" }, after: { name: "Ali", basicSalarySen: 2, updatedAt: "b" } }),
    { before: { basicSalarySen: 1 }, after: { basicSalarySen: 2 } },
  );
  const create = { resource: "x", resourceId: "y", action: "create", before: null, after: { a: 1 } };
  assert.deepEqual(audit.storedSnapshots(create), { before: null, after: { a: 1 } });
});

test("job-card labels: a repeated department gets the card id so two cards never share a label", () => {
  const m = hooks.jobCardLabels([
    { id: "jc-aaaaaa1", departmentCode: "UPHOLSTERY", wipLabel: "Headboard" },
    { id: "jc-bbbbbb1", departmentCode: "FAB_CUT" },
    { id: "jc-cccccc2", departmentCode: "FAB_CUT" },
  ]);
  assert.equal(m.get("jc-aaaaaa1"), "UPHOLSTERY Headboard");
  assert.equal(m.get("jc-bbbbbb1"), "FAB_CUT [bbbbb1]");
  assert.equal(m.get("jc-cccccc2"), "FAB_CUT [ccccc2]");
});
