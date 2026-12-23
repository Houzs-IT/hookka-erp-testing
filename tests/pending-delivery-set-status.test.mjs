// ---------------------------------------------------------------------------
// pending-delivery-set-status.test.mjs — owner 2026-12-21: on Pending Delivery
// (1) a line whose sales order was partly sent shows the DOs that took the rest,
// and (2) the pillows counted in a sofa's "7/7" show it too, not a dash.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { groupSoDos, splitSoDos } = await import("../src/lib/so-sent-dos.ts");

test("one sorted list of DOs per sales order; cancelled DOs and blanks are left out", () => {
  const out = groupSoDos([
    { salesOrderNo: "SO-1", doNo: "DO-10", status: "DELIVERED" },
    { salesOrderNo: "SO-1", doNo: "DO-9", status: "DRAFT" },
    { salesOrderNo: "SO-1", doNo: "DO-10", status: "DELIVERED" },
    { salesOrderNo: "SO-1", doNo: "DO-11", status: "CANCELLED" },
    { salesOrderNo: "", doNo: "DO-12", status: "LOADED" },
  ]);
  assert.deepEqual(Object.keys(out), ["SO-1"]);
  assert.deepEqual(out["SO-1"], [{ doNo: "DO-9", status: "DRAFT" }, { doNo: "DO-10", status: "DELIVERED" }]);
  assert.deepEqual(splitSoDos(out["SO-1"]), { sent: ["DO-10"], draft: ["DO-9"] });
  assert.deepEqual(splitSoDos(undefined), { sent: [], draft: [] });
});

test("the route returns them with the linked POs and the column shows them; the snapshot key moved", () => {
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const route = read("api/routes/delivery-orders.ts");
  assert.match(route, /return c\.json\(\{ success: true, poIds, soDos \}\);/);
  assert.match(route, /doi\.salesOrderNo AS "salesOrderNo", d\.doNo AS "doNo", d\.status AS "status"/);
  const page = read("pages/delivery/index.tsx");
  assert.match(page, /splitSoDos\(row\.soDos\)/);
  // the server list can be a moment old: rows already on a DO are filtered out, and carry the SO's DOs
  assert.match(page, /\.filter\(\(r\) => !gone\.has\(r\.id\)\)\s*\.map\(\(r\) => \(\{ \.\.\.r, soDos: linkedRaw\?\.soDos\?\.\[r\.salesOrderNo\] \}\)\)/);
  const pipe = read("lib/delivery-pipeline.ts");
  assert.match(pipe, /setPillowIds\.has\(po\.id\) && sofaSoIds\.has\(po\.salesOrderId \|\| ""\) && !!soSet && soSet\.ready === soSet\.total/);
});
