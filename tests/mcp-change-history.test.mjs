// ---------------------------------------------------------------------------
// mcp-change-history.test.mjs — the AI connector's change_history (owner
// 2026-12-13; same tool and reply shape as Houzs PR 6515).
//
//   1. Malaysia time, who, changes as {field, from, to}, newest first.
//   2. Permission: a refused document means its history is NEVER read.
//   3. A sales order adds its status timeline, minus the echo of a journaled move.
//   4. An employee: record / attendance / payslips; a stream the reader may not
//      read is listed under notShown, the rest still answers.
//   5. The tool is registered and reads /api/audit-events only through the gated fixed read.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}
const h = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/mcp-change-history.ts")).href);

const search = (kind, id, label) => ({ ok: true, status: 200, value: { data: { groups: [{ kind, items: [{ id, label }] }] } } });

function deps(routes, history) {
  const calls = [];
  return {
    calls,
    read: async (path, q) => {
      calls.push(path);
      const r = routes[path];
      return r ? (typeof r === "function" ? r(q) : r) : { ok: false, status: 404, message: "not found", note: "" };
    },
    readHistory: async (resource, id) => {
      calls.push(`history:${resource}:${id}`);
      return history[resource] ?? { ok: false, status: 403, message: "Not available to your role.", note: "" };
    },
  };
}

test("malaysiaTime: Postgres and ISO times, shown as MYT", () => {
  assert.equal(h.malaysiaTime("2026-12-13 01:05:00.123+00"), "2026-12-13 09:05 MYT");
  assert.equal(h.malaysiaTime("2026-12-12T17:30:00.000Z"), "2026-12-13 01:30 MYT");
  assert.equal(h.malaysiaTime("nonsense"), "");
});

test("delivery order: entries newest first with who, when and field from -> to", async () => {
  const d = deps(
    {
      "/api/search": search("delivery_order", "do-1", "DO-2612-001"),
      "/api/delivery-orders/do-1": { ok: true, status: 200, value: { data: { doNo: "DO-2612-001" } } },
    },
    {
      "delivery-orders": {
        ok: true,
        status: 200,
        value: {
          data: [
            { ts: "2026-12-13 01:00:00+00", actorUserName: "Siti", action: "update", before: { status: "LOADED" }, after: { status: "DELIVERED" }, source: "ui" },
            { ts: "2026-12-12 01:00:00+00", actorUserName: "Driver QR link, no login (token ...123456)", action: "driver-scan", before: { status: "LOADED" }, after: { status: "DISPATCHED" }, source: "scan" },
            { ts: "2026-12-11 01:00:00+00", actorUserName: "Ali", action: "create", before: null, after: { status: "DRAFT", doNo: "DO-2612-001" } },
          ],
        },
      },
    },
  );
  const r = await h.runChangeHistory(d, "DO-2612-001", undefined);
  assert.equal(r.isError, false);
  const out = JSON.parse(r.text);
  assert.equal(out.document, "Delivery order DO-2612-001");
  assert.equal(out.count, 3);
  assert.deepEqual(out.entries[0], { when: "2026-12-13 09:00 MYT", who: "Siti", action: "update", changes: [{ field: "status", from: "LOADED", to: "DELIVERED" }] });
  assert.equal(out.entries[1].source, "scan");
  assert.deepEqual(out.entries[2].changes, [{ field: "status", from: null, to: "DRAFT" }, { field: "doNo", from: null, to: "DO-2612-001" }]);
  assert.deepEqual(d.calls, ["/api/search", "/api/delivery-orders/do-1", "history:delivery-orders:do-1"], "the document is opened BEFORE its history");
});

test("no permission to the document: refused, and the history is never read", async () => {
  const d = deps(
    {
      "/api/search": search("production_order", "po-1", "SO-2611-011-01"),
      "/api/production-orders/po-1": { ok: false, status: 403, message: "Not available to your role.", note: "no permission" },
    },
    { "production-orders": { ok: true, status: 200, value: { data: [{ ts: "2026-12-13T00:00:00Z", action: "scan" }] } } },
  );
  const r = await h.runChangeHistory(d, "SO-2611-011-01", 10);
  assert.equal(r.isError, true);
  assert.equal(r.status, 403);
  assert.match(r.text, /do not have permission to open this production order/);
  assert.ok(!d.calls.some((x) => x.startsWith("history:")), "history not read");
});

test("sales order: the status timeline is added; a move the journal already has is not shown twice", async () => {
  const d = deps(
    {
      "/api/sales-orders/so-1": {
        ok: true,
        status: 200,
        value: {
          data: { companySOId: "SO-2611-011" },
          statusHistory: [
            { fromStatus: "DRAFT", toStatus: "CONFIRMED", changedBy: "Lim", timestamp: "2026-11-03T02:00:10Z" },
            { fromStatus: "SHIPPED", toStatus: "DELIVERED", changedBy: "System", timestamp: "2026-11-20T02:00:00Z" },
          ],
        },
      },
    },
    { "sales-orders": { ok: true, status: 200, value: { data: [{ ts: "2026-11-03T02:00:00Z", actorUserName: "Lim", action: "confirm", before: { status: "DRAFT" }, after: { status: "CONFIRMED" } }] } } },
  );
  const out = JSON.parse((await h.runChangeHistory(d, "sales_order:so-1", undefined)).text);
  assert.equal(out.document, "Sales order SO-2611-011");
  assert.deepEqual(out.entries.map((e) => e.action), ["status", "confirm"]);
  assert.equal(out.entries[0].who, "System");
});

test("employee: record, attendance and payslips; a stream without permission is named, not fatal", async () => {
  const d = deps(
    {
      "/api/search": { ok: true, status: 200, value: { data: { groups: [{ kind: "employee", items: [{ id: "w-ali", label: "Ali", sub: ["W012"] }] }] } } },
      "/api/workers/w-ali": { ok: true, status: 200, value: { data: { empNo: "W012", name: "Ali" } } },
    },
    {
      workers: { ok: true, status: 200, value: { data: [{ ts: "2026-12-01T00:00:00Z", actorUserName: "HR", action: "salary", before: { "Salary from 2026-12-01.basicSalarySen": null }, after: { "Salary from 2026-12-01.basicSalarySen": 200000 } }] } },
      attendance: { ok: true, status: 200, value: { data: [{ ts: "2026-12-12T00:01:00Z", actorUserName: "Ali (W012), worker app", action: "clock_in", before: {}, after: { "2026-12-12.clockIn": "08:01" }, source: "scan" }] } },
    },
  );
  const out = JSON.parse((await h.runChangeHistory(d, "W012", undefined)).text);
  assert.equal(out.document, "Employee W012");
  assert.deepEqual(out.entries.map((e) => e.about), ["attendance", "employee record / salary"]);
  assert.deepEqual(out.notShown, ["payslips (no permission)"]);
});

test("unknown kind and empty number are refused in plain words", async () => {
  const d = deps({ "/api/search": search("customer", "c-1", "ACME") }, {});
  assert.match((await h.runChangeHistory(d, "ACME", 5)).text, /No change history is kept for this kind of record \(customer\)/);
  assert.equal((await h.runChangeHistory(d, "", 5)).status, 400);
});

test("change_history is registered and reads the journal only through the gated fixed read", () => {
  const src = readFileSync(resolve(process.cwd(), "src/api/routes/mcp.ts"), "utf8");
  assert.match(src, /name: "change_history"/);
  assert.match(src, /readValue\(c, token, AUDIT_EVENTS_PATH, \{ resource, resourceId, limit \}, \{ path: AUDIT_EVENTS_PATH, resources: \[resource\] \}\)/);
  const access = readFileSync(resolve(process.cwd(), "src/api/lib/mcp-access.ts"), "utf8");
  assert.match(access, /"\/api\/audit-events",/, "erp_get still cannot read the journal directly");
});
