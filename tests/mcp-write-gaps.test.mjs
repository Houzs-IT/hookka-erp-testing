// MCP write gaps (audit of main 6f053a50): 12 catalog routes whose handler
// casts c.req.json() now carry a body schema read from the handler; a guard
// fails CI for any callable route that reads a body but has neither bodyKeys
// nor bodyTypes; propose_attachment reaches SO / invoice / product / service
// case files, journals, other-party bills and meetings; a service-order return
// scrap is a stock write-off at high. ZZTEST fixtures only.
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const at = await import("../src/api/lib/mcp-attachments.ts");
const dg = await import("../src/api/lib/mcp-delegation.ts");
const CATALOG = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));
const MCP_SRC = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/api/lib/mcp-change-wrappers.ts", import.meta.url), "utf8");

const allowed = (method, path, body) => ch.changeRequestAllowed({ method, path, body });

const REALISTIC = [
  ["PUT", "/api/bom/zz-bom-1", { version: "v2", status: "ACTIVE", effectiveFrom: "2026-12-17", totalMinutes: 95 }],
  ["PUT", "/api/bom-master-templates/zz-tpl-1", { category: "SOFA", label: "ZZTEST sofa master", isDefault: false, l1Processes: [{ dept: "FAB_CUT", minutes: 10 }], l1Materials: [], wipItems: [] }],
  ["PATCH", "/api/cnc-templates/zz-cnc-1", { displayName: "ZZTEST 6ft headboard", material: "wood", pltMetres: 2.4 }],
  ["PATCH", "/api/production-folders/zz-folder-1", { name: "ZZTEST week 51", description: "rush orders" }],
  ["PUT", "/api/delivery-orders/zz-do-1", { deliveryDate: "2026-12-18", driverName: "ZZTEST Driver", remarks: "call before arrival", items: [{ productionOrderId: "zz-po-1", quantity: 1 }] }],
  ["PUT", "/api/kpi/payout/zz-u-1", { mode: "MONTHLY_CASH", amountSen: 50000, bands: [{ minScore: 80, payPct: 100, payAmountSen: null }] }],
  ["PUT", "/api/kpi/checklist/zz_checklist", { userId: "zz-u-1", period: "2026-12", itemIndex: 0, done: true, note: "checked" }],
  ["PATCH", "/api/meetings/meetings/123", { title: "ZZTEST weekly", start: "2026-12-18T02:00:00.000Z", end: "2026-12-18T03:00:00.000Z", roomId: 2, attendees: ["zz-u-2"], videoType: "none", notes: "", repeat: "none", scope: "one" }],
  ["PUT", "/api/scan-po/customer-rules/zz-c-1", { ocrPromptRules: "ZZTEST: the PO number is top right." }],
  ["PATCH", "/api/scan-po/samples/by-po/ZZTEST-CPO-1", { gold: true }],
];

test("the 12 audited routes: a realistic body passes the fence, each at its tier", () => {
  for (const [m, p, body] of REALISTIC) {
    const r = allowed(m, p, body);
    assert.equal(r.ok, true, `${m} ${p}: ${r.error}`);
  }
  const tier = (m, p) => ch.matchRoute(m, p).route.tier;
  assert.equal(tier("PUT", "/api/delivery-orders/zz-do-1"), "high");
  assert.equal(tier("PUT", "/api/kpi/payout/zz-u-1"), "high");
  assert.equal(tier("PUT", "/api/kpi/checklist/zz_checklist"), "high");
  assert.equal(tier("PATCH", "/api/meetings/meetings/123"), "normal");
  // Never, with the reason: the raw-material edit deletes fabric tracking rows; no screen calls the per-person assignments PUT.
  // Opened without the fields whose change deletes the fabric rows (owner 2026-12-22; tests/mcp-top-used-actions.test.mjs).
  assert.equal(allowed("PUT", "/api/raw-materials/zz-rm-1", { description: "ZZTEST foam" }).ok, true);
  assert.equal(allowed("PUT", "/api/raw-materials/zz-rm-1", { itemCode: "X" }).ok, false);
  assert.match(allowed("PUT", "/api/kpi/assignments/zz-u-1", { assignments: [] }).ai.why, /no ERP screen calls it/);
});

test("the body schemas refuse what the handlers would mis-read or clear", () => {
  assert.match(allowed("PATCH", "/api/cnc-templates/zz-cnc-1", { material: "steel" }).error, /must be one of/);
  assert.match(allowed("PATCH", "/api/production-folders/zz-folder-1", { name: "x", jobCards: [] }).error, /does not take "Job cards"/);
  assert.match(allowed("PUT", "/api/kpi/checklist/zz_checklist", { period: "Dec", itemIndex: 0 }).error, /YYYY-MM/);
  assert.match(allowed("PUT", "/api/kpi/payout/zz-u-1", { mode: "MONTHLY_CASH", amountSen: 50000 }).error, /"bands" must be sent/, "left out, the ladder is reset to the default");
  assert.match(allowed("PUT", "/api/bom-master-templates/zz-tpl-1", { category: "SOFA", label: "x" }).error, /must be sent/, "left out, the lists are emptied");
  assert.match(allowed("PUT", "/api/scan-po/customer-rules/zz-c-1", { ocrPromptRules: "" }).error, /must be sent/);
  assert.match(allowed("PUT", "/api/delivery-orders/zz-do-1", { proofOfDelivery: { receiverIC: "zz" } }).error, /does not take "Proof of delivery"/, "POD is the driver app's");
  assert.match(allowed("PUT", "/api/delivery-orders/zz-do-1", { status: "SHIPPED" }).error, /must be one of/);
  assert.match(allowed("PUT", "/api/delivery-orders/zz-do-1", { status: "DELETED" }).error, /never deletes/);
  assert.match(allowed("PATCH", "/api/meetings/meetings/123", { guestEmails: ["zz@example.com"] }).error, /does not take "Guest emails"/, "outside guests only through propose_meeting");
});

test("PUT /api/delivery-orders/:id reads its own lines back: a call that drops a line is refused", async () => {
  const route = ch.matchRoute("PUT", "/api/delivery-orders/zz-do-1").route;
  const deps = { read: async (p) => (p === "/api/delivery-orders/zz-do-1" ? { status: 200, body: { success: true, data: { id: "zz-do-1", items: [{ productionOrderId: "zz-po-1" }, { productionOrderId: "zz-po-2" }] } } } : { status: 404, body: {} }) };
  assert.equal(await ch.ownLinesError(deps, route, { id: "zz-do-1" }, { items: [{ productionOrderId: "zz-po-1" }, { productionOrderId: "zz-po-2" }] }), null);
  assert.match(await ch.ownLinesError(deps, route, { id: "zz-do-1" }, { items: [{ productionOrderId: "zz-po-1" }] }), /would drop ID ending zzpo2/);
});

// A named tool builds the body these routes take (the body is not the AI's own).
const NAMED_TOOL = {
  "POST /api/delivery-orders": "propose_delivery_order",
  "POST /api/meetings/meetings": "propose_meeting",
  "POST /api/purchase-orders/:id/supplier-date": "propose_po_supplier_date",
};

test("guard: every callable route that reads a body has bodyKeys or bodyTypes, a settings-key value shape, or a named tool", () => {
  const gaps = [];
  for (const r of CATALOG.routes) {
    if (r.tier === "never" || !r.readsBody || r.bodyKeys.length || r.bodyTypes) continue;
    if (r.via === "PUT /api/kv-config/:key") continue; // a settings key: its keys are the stored value's own, deep-merged and never shortened (kv-config.ts)
    const tool = NAMED_TOOL[`${r.method} ${r.path}`];
    if (tool && MCP_SRC.includes(`"${tool}"`)) continue;
    gaps.push(`${r.method} ${r.path}`);
  }
  assert.deepEqual(gaps, [], "propose_change refuses every key of these: add a body schema in mcp-write-overrides.json (read from the handler), or make them never with a reason");
});

test("POST /api/service-orders/:id/returns/:rid/scrap is a stock write-off: high, not a delete, never takes who did it", () => {
  assert.equal(ch.isDeleteRoute("POST", "/api/service-orders/:id/returns/:rid/scrap"), false);
  assert.equal(ch.isDeleteRoute("POST", "/api/x/:id/scrap"), true, "only that route");
  assert.equal(ch.matchRoute("POST", "/api/service-orders/zz-so-1/returns/zz-r-1/scrap").route.tier, "high");
  assert.equal(allowed("POST", "/api/service-orders/zz-so-1/returns/zz-r-1/scrap", { fgBatchId: "zz-b-1", notes: "ZZTEST water damage" }).ok, true);
  assert.match(allowed("POST", "/api/service-orders/zz-so-1/returns/zz-r-1/scrap", { adjustedBy: "zz-boss" }).error, /does not take "Adjusted by"/);
});

// ── propose_attachment: the new targets ─────────────────────────────────────
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n").toString("base64");
const SEED = {
  "/api/sales-orders": [{ id: "zz-so-1", companySOId: "ZZTEST-SO-1", status: "CONFIRMED" }, { id: "zz-so-2", companySOId: "ZZTEST-SO-DUP", status: "CONFIRMED" }, { id: "zz-so-3", companySOId: "ZZTEST-SO-DUP", status: "CONFIRMED" }],
  "/api/invoices": [{ id: "zz-inv-1", invoiceNo: "ZZTEST-INV-1", status: "SENT" }],
  "/api/products": [{ id: "zz-p-1", code: "ZZTEST-P-1" }],
  "/api/service-cases": [{ id: "zz-case-1", caseNo: "ZZTEST-CASE-1", status: "OPEN" }],
  "/api/accounting/journals": [{ id: "zz-jv-1", entryNo: "ZZTEST-JV-1", status: "POSTED", lifecycleState: "ACTIVE" }, { id: "zz-jv-2", entryNo: "ZZTEST-JV-2", status: "REVERSED", lifecycleState: "ACTIVE" }],
  "/api/accounting/other-party-bills": [{ id: "zz-opb-1", billNo: "ZZTEST-OPB-1", status: "OPEN", lifecycleState: "ACTIVE" }],
  "/api/meetings/meetings/123": { id: 123, title: "ZZTEST weekly", status: "scheduled" },
};
const read = async (path, query) => {
  const v = SEED[path];
  if (v === undefined) return { status: 404, body: {} };
  if (!Array.isArray(v)) return { status: 200, body: v };
  const q = String(query?.search ?? "").toLowerCase();
  return { status: 200, body: { success: true, data: q ? v.filter((r) => Object.values(r).some((x) => String(x).toLowerCase().includes(q))) : v } };
};
async function harness(can = async () => true) {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of [...ch.catalogModules().map((x) => x.module), "sales-orders", "invoices", "products", "service-cases", "accounting", "meetings"]) {
    db.kv.set(ch.moduleSwitchKey(m, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m, true), JSON.stringify({ enabled: true }));
  }
  const writes = [];
  const deps = { db, tokenId: "t1", userId: "zztest-u1", userName: "ZZTEST Clerk", role: "SUPER_ADMIN", now: () => Date.parse("2026-12-17T02:00:00Z"), can, read, write: async (_id, req) => (writes.push(req), { status: 201, body: { success: true } }) };
  return { deps, writes };
}
const pending = (deps) => [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).filter((x) => x.name === "propose_attachment").pop();

test("propose_attachment: SO / invoice / product / case files, journal, other-party bill and meeting, each HIGH and to its own upload shape", async () => {
  const { deps, writes } = await harness();
  const cases = [
    ["so", "ZZTEST-SO-1", "/api/files", { resourceType: "SO", resourceId: "zz-so-1" }],
    ["invoice", "ZZTEST-INV-1", "/api/files", { resourceType: "INVOICE", resourceId: "zz-inv-1" }],
    ["product", "ZZTEST-P-1", "/api/files", { resourceType: "PRODUCT", resourceId: "zz-p-1" }],
    ["case", "ZZTEST-CASE-1", "/api/files", { resourceType: "SERVICE_CASE", resourceId: "zz-case-1" }],
    ["jv", "ZZTEST-JV-1", "/api/accounting/journals/zz-jv-1/attachments", undefined],
    ["opb", "ZZTEST-OPB-1", "/api/accounting/other-party-bills/ZZTEST-OPB-1/attachments", undefined],
    ["meeting", "123", "/api/meetings/meetings/123/files", undefined],
  ];
  for (const [target, number, path, fields] of cases) {
    const p = await wa.proposeChange(deps, "propose_attachment", { target, number, file_name: "doc.pdf", mime_type: "application/pdf", base64: PDF });
    assert.equal(p.ok, true, `${target}: ${p.text}`);
    assert.equal(p.tier, "high", target);
    const q = pending(deps).requests[0];
    assert.equal(q.path, path, target);
    assert.deepEqual(q.upload.fields, fields, target);
    assert.equal(ch.changeRequestAllowed({ method: "POST", path: q.path, body: {}, upload: q.upload }).ok, true, `fence ${target}`);
    assert.equal(dg.notDelegableReason(pending(deps)), "an attachment stays with the person who gave the file", `${target}: a stand-in never approves it`);
  }
  assert.equal(writes.length, 0, "nothing written at propose");
  // A meeting's files go in the "files" field the route reads.
  assert.ok(at.uploadBody({ as: "multipart", field: "files", fileName: "a.pdf", mime: "application/pdf", b64: PDF }).form.get("files"));
});

test("propose_attachment: the number must match exactly one record the person can open; a reversed journal takes none; the route's permission applies", async () => {
  const { deps } = await harness();
  const go = (target, number) => wa.proposeChange(deps, "propose_attachment", { target, number, file_name: "doc.pdf", mime_type: "application/pdf", base64: PDF });
  assert.match((await go("so", "ZZTEST-SO-DUP")).text, /matches 2/);
  assert.match((await go("so", "ZZTEST-SO-404")).text, /No sales order/);
  assert.match((await go("jv", "ZZTEST-JV-2")).text, /REVERSED/);
  assert.match((await go("meeting", "999")).text, /No meeting/);
  assert.match((await go("meeting", "../1")).text, /digits/);
  const noUpdate = await harness(async (r, a) => !(r === "sales-orders" && a === "update"));
  assert.equal((await wa.proposeChange(noUpdate.deps, "propose_attachment", { target: "so", number: "ZZTEST-SO-1", file_name: "doc.pdf", mime_type: "application/pdf", base64: PDF })).ok, false, "files:create alone is not enough for a sales order");
  // The fence: a resourceType that is not a target, an extra field, or a meeting upload in the wrong field is refused.
  const up = { as: "multipart", fileName: "a.pdf", mime: "application/pdf", b64: PDF };
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/files", body: {}, upload: { ...up, fields: { resourceType: "CUSTOMER_CONSENT", resourceId: "x" } } }).ok, false);
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/meetings/meetings/123/files", body: {}, upload: up }).ok, false);
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/meetings/meetings/123/files", body: {}, upload: { ...up, field: "files" } }).ok, true);
});
