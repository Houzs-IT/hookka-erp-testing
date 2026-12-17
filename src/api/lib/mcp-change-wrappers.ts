// ---------------------------------------------------------------------------
// mcp-change-wrappers.ts — the named AI Connector change tools (round 5, owner
// 2026-12-13). Friendlier than propose_change: they take document NUMBERS,
// resolve them as the person, check what the ERP screen checks, and show the
// richer preview the screen would (which production orders an SO date moves,
// the new line total of a price change). Each builds the same ChangePayload as
// propose_change, so confirm / fence / audit are one path (mcp-change.ts).
//
//   propose_production_date  PATCH /api/production-orders/:id  {targetEndDate} | {jobCardId, dueDate}
//   propose_so_dates         PATCH /api/sales-orders/:id/dates
//   propose_sales_order      POST  /api/sales-orders           (a DRAFT; the ERP prices it)
//   propose_so_confirm       POST  /api/sales-orders/:id/confirm
//   propose_customer_price   POST  /api/customer-products/:cpId/prices
//   propose_so_prices        PATCH /api/sales-orders/:id/prices (reason required)
//   propose_case_update      PUT   /api/service-cases/:id  (+ PUT /:id/status)
//   propose_po_supplier_date POST  /api/purchase-orders/:id/supplier-date
//   propose_delivery_order   POST  /api/delivery-orders         (a DRAFT)
//   propose_job_card_complete PATCH /api/production-orders/:id {jobCardId, completedDate, status, pic1Id} (lib/mcp-job-card.ts)
//   approve / reject, approve_time_adjustment, reject_time_adjustment,
//   propose_public_holiday_add                                  (lib/mcp-approvals.ts)
//
// Bulk production dates are one PATCH per production order (each armed on its
// own). /bulk-patch is not used: it re-calls PATCH /:id over the network with
// the caller's token, which the connector's write fence refuses by design.
// ---------------------------------------------------------------------------
import { docOf, getPath, type ChangeDeps, type ChangePayload, type DocWatch } from "./mcp-change";
import { pickSupplierDateSlot, readSupplierDates, supplierDateLabel } from "../../lib/po-supplier-dates";
import { repriceSoItems, soPriceEditBlock } from "./so-price-edit";
import { APPROVAL_WRAPPERS, APPROVAL_WRAPPER_MODULE } from "./mcp-approvals";
import { buildAttachment } from "./mcp-attachments";
import { buildFromDocument } from "./mcp-doc-intake";
import { buildJobCardComplete } from "./mcp-job-card";

type Obj = Record<string, unknown>;
type Built = { ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number };

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const SAFE = /^[A-Za-z0-9._-]{1,80}$/;
const bad = (error: string, status = 400): Built => ({ ok: false, error, status });
const myToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

/** A date the AI passes: "2026-12-20" (also "2026-12-20T…"). */
export function ymd(v: unknown): string | null {
  const t = s(v).trim().slice(0, 10);
  return YMD.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) ? t : null;
}

/** "RM 1,234.50", "1234.5", 1234.5 → sen. */
export function toSen(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
  const t = s(v).replace(/rm/i, "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

// ── finding a record as the person ──────────────────────────────────────────

type Kind = "production_order" | "sales_order" | "service_case" | "purchase_order";
const API: Record<Kind, { api: string; label: string }> = {
  production_order: { api: "/api/production-orders", label: "production order" },
  sales_order: { api: "/api/sales-orders", label: "sales order" },
  service_case: { api: "/api/service-cases", label: "service case" },
  purchase_order: { api: "/api/purchase-orders", label: "purchase order" },
};

export function pickHit(searchBody: unknown, kind: string, q: string): string | null {
  const items = arr(obj(obj(searchBody).data).groups).filter((g) => s(g.kind) === kind).flatMap((g) => arr(g.items));
  const lc = q.trim().toLowerCase();
  const exact = items.find((it) => s(it.label).toLowerCase() === lc || s(it.id).toLowerCase() === lc);
  if (exact) return s(exact.id) || null;
  return items.length === 1 ? s(items[0].id) || null : null;
}

/** id, number or `kind:id` → the GET reply, as the person. */
export async function findDoc(deps: ChangeDeps, kind: Kind, raw: unknown): Promise<{ ok: true; id: string; body: unknown } | { ok: false; error: string; status: number }> {
  const { api, label } = API[kind];
  const q = s(raw).trim();
  if (!q || q.length > 80) return { ok: false, error: `Give the ${label} number.`, status: 400 };
  const pref = new RegExp(`^${kind}:(${SAFE.source.slice(1, -1)})$`).exec(q);
  const tryId = async (id: string) => {
    const r = await deps.read(`${api}/${id}`);
    return r;
  };
  if (pref || SAFE.test(q)) {
    const r = await tryId(pref ? pref[1] : q);
    if (r.status === 200) return { ok: true, id: s(docOf(r.body).id) || (pref ? pref[1] : q), body: r.body };
    if (r.status === 403) return { ok: false, error: `You don't have access to ${label}s.`, status: 403 };
  }
  const sr = await deps.read("/api/search", { q, limit: 8 });
  if (sr.status === 403) return { ok: false, error: `You don't have access to ${label}s.`, status: 403 };
  const id = sr.status === 200 ? pickHit(sr.body, kind, q) : null;
  if (!id || !SAFE.test(id)) return { ok: false, error: `No ${label} matches "${q}" — give its exact number.`, status: 404 };
  const r = await tryId(id);
  if (r.status !== 200) return { ok: false, error: r.status === 403 ? `You don't have access to ${label}s.` : `${label} ${q} could not be read (HTTP ${r.status}).`, status: r.status };
  return { ok: true, id, body: r.body };
}

async function findCustomer(deps: ChangeDeps, raw: unknown): Promise<{ ok: true; c: Obj } | { ok: false; error: string; status: number }> {
  const q = s(raw).trim();
  if (!q) return { ok: false, error: "Give the customer (name or code).", status: 400 };
  if (SAFE.test(q) && q.startsWith("cust-")) {
    const r = await deps.read(`/api/customers/${q}`);
    if (r.status === 200) return { ok: true, c: docOf(r.body) };
  }
  const r = await deps.read("/api/customers", { search: q });
  if (r.status === 403) return { ok: false, error: "You don't have access to customers.", status: 403 };
  const rows = Array.isArray(obj(r.body).data) ? arr(obj(r.body).data) : arr(r.body);
  const lc = q.toLowerCase();
  const exact = rows.filter((c) => s(c.code).toLowerCase() === lc || s(c.name).toLowerCase() === lc);
  const hit = exact.length === 1 ? exact[0] : rows.length === 1 ? rows[0] : null;
  if (!hit) return { ok: false, error: rows.length ? `"${q}" matches ${rows.length} customers (${rows.slice(0, 6).map((c) => `${s(c.code)} ${s(c.name)}`).join(", ")}) — say which.` : `No customer matches "${q}".`, status: rows.length ? 400 : 404 };
  return { ok: true, c: hit };
}

const field = (label: string, get: string, intended: unknown) => ({ label, get, intended, before: undefined as unknown });

// ── 1. production order dates ───────────────────────────────────────────────

export async function buildProductionDate(deps: ChangeDeps, args: Obj): Promise<Built> {
  const items = Array.isArray(args.changes) ? arr(args.changes) : [args];
  if (!items.length) return bad("Give at least one change.");
  if (items.length > 20) return bad("At most 20 changes in one proposal.");
  const payload: ChangePayload = { name: "propose_production_date", module: "production-orders", tier: "normal", requests: [], docs: [], title: `Change production dates on ${items.length} production order${items.length > 1 ? "s" : ""}.` };
  const warnings: string[] = [];
  for (const it of items) {
    const f = await findDoc(deps, "production_order", it.production_order ?? it.number_or_id ?? it.number);
    if (!f.ok) return f;
    const po = docOf(f.body);
    const poNo = s(po.poNo) || f.id;
    if (["COMPLETED", "CANCELLED"].includes(s(po.status))) return bad(`${poNo} is ${s(po.status)} — its dates can no longer be changed.`, 409);
    const doc: DocWatch = payload.docs.find((d) => d.id === f.id) ?? { resource: "production-orders", id: f.id, number: poNo, readPath: `/api/production-orders/${f.id}`, fields: [] };
    if (!payload.docs.includes(doc)) payload.docs.push(doc);
    const target = it.target_end_date ?? it.targetEndDate;
    if (target !== undefined) {
      const d = ymd(target);
      if (!d) return bad(`${poNo}: give target_end_date as YYYY-MM-DD.`);
      doc.fields.push(field("targetEndDate", "targetEndDate", d));
      payload.requests.push({ method: "PATCH", path: `/api/production-orders/${f.id}`, body: { targetEndDate: d }, extraKeys: ["targetEndDate"] });
    }
    const dept = s(it.department ?? it.dept).trim().toUpperCase();
    const due = it.due_date ?? it.dueDate;
    if (dept || due !== undefined) {
      const d = ymd(due);
      if (!dept || !d) return bad(`${poNo}: a job card date needs department and due_date (YYYY-MM-DD).`);
      const cards = arr(po.jobCards).filter((j) => s(j.departmentCode).toUpperCase() === dept || s(j.id) === s(it.job_card));
      const named = s(it.job_card).trim().toLowerCase();
      const pick = cards.length > 1 && named ? cards.filter((j) => s(j.id).toLowerCase() === named || s(j.wipLabel).toLowerCase() === named) : cards;
      if (!pick.length) return bad(`${poNo} has no ${dept} job card. Its cards: ${arr(po.jobCards).map((j) => s(j.departmentCode)).join(", ") || "none"}.`, 404);
      if (pick.length > 1) return bad(`${poNo} has ${pick.length} ${dept} job cards (${pick.map((j) => s(j.wipLabel) || s(j.id)).join("; ")}) — give job_card.`);
      const jc = pick[0];
      if (["COMPLETED", "TRANSFERRED"].includes(s(jc.status)) || s(jc.completedDate)) return bad(`${poNo} ${dept} is already completed — its date is not changed.`, 409);
      if (s(jc.distributedAt)) return bad(`${poNo} ${dept} was already sent to production, so its due date is locked. Untick "Sent" in the ERP first if it really must change.`, 409);
      doc.fields.push(field(`${dept} due date`, `jobCards[id=${s(jc.id)}].dueDate`, d));
      payload.requests.push({ method: "PATCH", path: `/api/production-orders/${f.id}`, body: { jobCardId: s(jc.id), dueDate: d }, extraKeys: ["jobCardId", "dueDate"] });
    }
  }
  if (!payload.requests.length) return bad("Nothing to change — give target_end_date, or department + due_date.");
  if (payload.requests.length > 1) warnings.push(`${payload.requests.length} separate saves, in order; if one is refused the rest are not made.`);
  return { ok: true, payload, warnings };
}

// ── 2. sales order delivery dates ───────────────────────────────────────────

const NO_CASCADE = new Set(["DRAFT", "PENDING", "DELIVERED", "INVOICED"]);

export async function buildSoDates(deps: ChangeDeps, args: Obj): Promise<Built> {
  const f = await findDoc(deps, "sales_order", args.number_or_id ?? args.number);
  if (!f.ok) return f;
  const top = obj(f.body);
  const so = docOf(f.body);
  const no = s(so.companySOId) || f.id;
  if (s(top.datesLockReason)) return bad(`${no}: ${s(top.datesLockReason)}`, 409);
  const body: Obj = {};
  const doc: DocWatch = { resource: "sales-orders", id: f.id, number: no, readPath: `/api/sales-orders/${f.id}`, fields: [] };
  const cdd = args.customer_delivery_date ?? args.customerDeliveryDate;
  const hdd = args.hookka_expected_dd ?? args.hookkaExpectedDD;
  if (cdd !== undefined) {
    const d = ymd(cdd);
    if (!d) return bad("Give customer_delivery_date as YYYY-MM-DD (it cannot be blank).");
    body.customerDeliveryDate = d;
    doc.fields.push(field("customerDeliveryDate", "customerDeliveryDate", d));
  }
  if (hdd !== undefined) {
    const d = ymd(hdd);
    if (!d) return bad("Give hookka_expected_dd as YYYY-MM-DD.");
    body.hookkaExpectedDD = d;
    doc.fields.push(field("hookkaExpectedDD", "hookkaExpectedDD", d));
  }
  if (!doc.fields.length) return bad("Give customer_delivery_date and / or hookka_expected_dd.");
  const status = s(so.status);
  const hookkaAfter = s(body.hookkaExpectedDD ?? so.hookkaExpectedDD).slice(0, 10);
  const pos = arr(top.linkedPOs);
  const notes: string[] = [];
  if (NO_CASCADE.has(status)) notes.push(`The order is ${status}, so no production dates move.`);
  else if (!pos.length) notes.push("The order has no production orders yet, so nothing else moves.");
  else {
    const rows = pos.slice(0, 30).map((p) => `${s(p.poNo)} (${s(p.status) || "?"}) target end ${s(p.targetEndDate).slice(0, 10) || "none"} -> ${hookkaAfter || `the new customer date minus the ${s(p.itemCategory) || "product"} buffer`}`);
    notes.push(`These ${pos.length} production order(s) move with it:\n  ${rows.join("\n  ")}${pos.length > 30 ? `\n  ... and ${pos.length - 30} more` : ""}\nTheir job cards not yet sent to the floor or completed are re-dated from it (when auto-schedule is on).`);
  }
  return {
    ok: true,
    payload: { name: "propose_so_dates", module: "sales-orders", tier: "normal", requests: [{ method: "PATCH", path: `/api/sales-orders/${f.id}/dates`, body }], docs: [doc], title: `Change the delivery dates of sales order ${no} (${s(so.customerName) || "customer"}, ${status}).`, notes },
    warnings: [],
  };
}

// ── 3. sales order: new draft, confirm ──────────────────────────────────────

export async function buildSalesOrder(deps: ChangeDeps, args: Obj): Promise<Built> {
  const cu = await findCustomer(deps, args.customer);
  if (!cu.ok) return cu;
  const cust = cu.c;
  if (s(cust.customerStage).toUpperCase() === "POTENTIAL") return bad(`${s(cust.name)} is still a potential customer (not confirmed in Customers), so no sales order can be raised yet.`);
  const items = arr(args.items);
  if (!items.length) return bad("Give at least one line: items [{product_code, quantity}].");
  if (items.length > 50) return bad("At most 50 lines.");
  const lines: Obj[] = [];
  const shown: string[] = [];
  const cats = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const code = s(it.product_code ?? it.productCode).trim();
    const qty = Number(it.quantity ?? 1);
    if (!code) return bad(`Line ${i + 1}: give product_code.`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) return bad(`Line ${i + 1}: quantity must be a whole number from 1.`);
    const pr = await deps.read("/api/products", { search: code });
    if (pr.status === 403) return bad("You don't have access to products.", 403);
    const prows = Array.isArray(obj(pr.body).data) ? arr(obj(pr.body).data) : arr(pr.body);
    const p = prows.find((x) => s(x.code).toLowerCase() === code.toLowerCase());
    if (!p) return bad(`Line ${i + 1}: no product with code ${code}.`, 404);
    const cat = s(p.category).toUpperCase();
    cats.add(cat);
    if (cat === "SOFA" && qty !== 1) return bad(`Line ${i + 1}: a sofa line is one unit — put ${qty} sofas on ${qty} lines.`);
    const line: Obj = { lineNo: i + 1, productId: s(p.id), productCode: s(p.code), productName: s(p.name), itemCategory: cat, quantity: qty };
    for (const [from, to] of [["fabric_code", "fabricCode"], ["size", "sizeLabel"], ["seat_height", "seatHeight"], ["notes", "notes"]] as const) {
      if (it[from] !== undefined && s(it[from]).trim()) line[to] = s(it[from]).trim();
    }
    lines.push(line);
    let price = "";
    const pf = await deps.read(`/api/customer-products/price-for/${s(p.id)}/${s(cust.id)}`);
    const base = obj(docOf(pf.body)).basePriceSen;
    if (pf.status === 200 && typeof base === "number") price = ` · list price RM ${(base / 100).toFixed(2)} before fabric tier / extras`;
    shown.push(`${i + 1}. ${s(p.code)} ${s(p.name)} × ${qty}${line.fabricCode ? ` · fabric ${s(line.fabricCode)}` : ""}${line.sizeLabel ? ` · size ${s(line.sizeLabel)}` : ""}${price}`);
  }
  if (cats.has("SOFA") && cats.has("BEDFRAME")) return bad("Sofas and bedframes cannot be on one sales order — make two.");
  const body: Obj = { customerId: s(cust.id), items: lines };
  const warnings: string[] = [];
  const hubs = arr(cust.deliveryHubs);
  const hubQ = s(args.hub).trim().toLowerCase();
  const hub = hubQ ? hubs.find((h) => [s(h.code), s(h.shortName), s(h.id)].some((x) => x.toLowerCase() === hubQ)) : hubs.find((h) => h.isDefault === true) ?? (hubs.length === 1 ? hubs[0] : undefined);
  if (hubQ && !hub) return bad(`${s(cust.name)} has no hub "${s(args.hub)}". Hubs: ${hubs.map((h) => s(h.shortName) || s(h.code)).join(", ") || "none"}.`);
  if (hub) body.hubId = s(hub.id);
  else if (hubs.length) warnings.push("No delivery hub picked: the draft saves, but it needs a hub before it can be confirmed.");
  for (const [from, to] of [["customer_po", "customerPOId"], ["customer_so", "customerSOId"], ["reference", "reference"]] as const) if (s(args[from]).trim()) body[to] = s(args[from]).trim();
  for (const [from, to] of [["customer_delivery_date", "customerDeliveryDate"], ["hookka_expected_dd", "hookkaExpectedDD"]] as const) {
    if (args[from] === undefined) continue;
    const d = ymd(args[from]);
    if (!d) return bad(`Give ${from} as YYYY-MM-DD.`);
    body[to] = d;
  }
  if (!body.customerDeliveryDate) warnings.push("No customer delivery date given.");
  const doc: DocWatch = {
    resource: "sales-orders",
    id: "",
    number: "",
    readPath: "",
    fields: [
      field("customer", "customerName", `${s(cust.code)} ${s(cust.name)}`.trim()),
      field("hub", "hubName", hub ? s(hub.shortName) || s(hub.code) : "(none)"),
      field("status", "status", "DRAFT"),
      field("lines", "items.length", lines.length),
      ...(body.customerDeliveryDate ? [field("customerDeliveryDate", "customerDeliveryDate", body.customerDeliveryDate)] : []),
      ...(body.customerPOId ? [field("customerPOId", "customerPOId", body.customerPOId)] : []),
    ],
    createdBy: { request: 0, idAt: "id", numberAt: "companySOId", readPath: "/api/sales-orders/{id}" },
  };
  return {
    ok: true,
    payload: { name: "propose_sales_order", module: "sales-orders", tier: "normal", requests: [{ method: "POST", path: "/api/sales-orders", body, extraKeys: ["customerId", "hubId", "customerPOId", "customerSOId", "reference", "customerDeliveryDate", "hookkaExpectedDD", "items"] }], docs: [doc], title: `Create a DRAFT sales order for ${s(cust.name)}. The ERP sets each price from the customer's price list, as the Create SO page does.`, notes: shown },
    warnings,
  };
}

export async function buildSoConfirm(deps: ChangeDeps, args: Obj): Promise<Built> {
  const f = await findDoc(deps, "sales_order", args.number_or_id ?? args.number);
  if (!f.ok) return f;
  const so = docOf(f.body);
  const no = s(so.companySOId) || f.id;
  const status = s(so.status);
  if (status !== "DRAFT" && status !== "PENDING") return bad(`${no} is ${status} — only a DRAFT or PENDING order is confirmed.`, 409);
  const warnings: string[] = [];
  if (!s(so.hubId)) warnings.push("The order has no delivery hub; the ERP refuses to confirm it if this customer has hubs.");
  const items = arr(so.items);
  const total = typeof so.totalSen === "number" ? ` · total RM ${(Number(so.totalSen) / 100).toFixed(2)}` : "";
  return {
    ok: true,
    payload: {
      name: "propose_so_confirm",
      module: "sales-orders",
      tier: "normal",
      requests: [{ method: "POST", path: `/api/sales-orders/${f.id}/confirm`, body: {} }],
      docs: [{ resource: "sales-orders", id: f.id, number: no, readPath: `/api/sales-orders/${f.id}`, fields: [field("status", "status", "CONFIRMED")] }],
      title: `Confirm sales order ${no} (${s(so.customerName)}, ${items.length} line(s)${total}). This creates its production orders and job cards.`,
    },
    warnings,
  };
}

// ── 4. customer selling price ───────────────────────────────────────────────

export async function buildCustomerPrice(deps: ChangeDeps, args: Obj): Promise<Built> {
  const cu = await findCustomer(deps, args.customer);
  if (!cu.ok) return cu;
  const cust = cu.c;
  const code = s(args.product_code ?? args.product).trim();
  if (!code) return bad("Give product_code.");
  const eff = args.effective_from === undefined ? myToday() : ymd(args.effective_from);
  if (!eff) return bad("Give effective_from as YYYY-MM-DD.");
  const list = await deps.read("/api/customer-products", { customerId: s(cust.id), asOf: eff });
  if (list.status === 403) return bad("You don't have access to customer prices.", 403);
  const rows = Array.isArray(obj(list.body).data) ? arr(obj(list.body).data) : arr(list.body);
  const cp = rows.find((r) => s(r.productCode).toLowerCase() === code.toLowerCase());
  if (!cp) return bad(`${code} is not on ${s(cust.name)}'s product list. Add it in Customers > Products first.`, 404);
  const base = toSen(args.price);
  const p1 = args.price1 === undefined ? undefined : toSen(args.price1);
  if (args.price !== undefined && base === null) return bad("Give price in RM, e.g. 1234.50.");
  if (p1 === null) return bad("Give price1 in RM, e.g. 1234.50.");
  if (base === null && p1 === undefined) return bad("Give price (and optionally price1) in RM.");
  const body: Obj = { effectiveFrom: eff, notes: `via AI Connector${s(args.notes).trim() ? `: ${s(args.notes).trim().slice(0, 300)}` : ""}` };
  const fields = [];
  if (base !== null) {
    body.basePriceSen = base;
    fields.push({ label: "basePriceSen", get: `[id=${s(cp.id)}].basePriceSen`, intended: base, before: cp.basePriceSen });
  }
  if (p1 !== undefined) {
    body.price1Sen = p1;
    fields.push({ label: "price1Sen", get: `[id=${s(cp.id)}].price1Sen`, intended: p1, before: cp.price1Sen });
  }
  if (fields.every((x) => x.before !== undefined && Number(x.before) === Number(x.intended))) return bad("That is already the price in force on that date.");
  const warnings: string[] = [];
  if (eff < myToday()) warnings.push(`Backdated to ${eff}: sales orders already saved keep their price.`);
  if (s(cp.category).toUpperCase() === "SOFA") warnings.push("Sofa seat-height prices are carried forward unchanged.");
  if (fields.some((x) => x.before === undefined)) warnings.push("The current price is hidden from you, so it cannot be shown.");
  return {
    ok: true,
    payload: {
      name: "propose_customer_price",
      module: "customer-products",
      tier: "normal",
      requests: [{ method: "POST", path: `/api/customer-products/${s(cp.id)}/prices`, body }],
      docs: [{ resource: "customer-products", id: s(cp.id), number: `${s(cust.code) || s(cust.name)} / ${s(cp.productCode)}`, readPath: "", fields }],
      title: `Set ${s(cust.name)}'s price for ${s(cp.productCode)} ${s(cp.productName)} from ${eff}.`,
    },
    warnings,
  };
}

// ── 5. sales order line prices ──────────────────────────────────────────────

export async function buildSoPrices(deps: ChangeDeps, args: Obj): Promise<Built> {
  const reason = s(args.reason).trim();
  if (!reason) return bad("Give the reason for the price change (it is kept with the price override).");
  const f = await findDoc(deps, "sales_order", args.number_or_id ?? args.number);
  if (!f.ok) return f;
  const so = docOf(f.body);
  const no = s(so.companySOId) || f.id;
  // The SO page's own lock (GET /api/sales-orders/:id pricesLockReason: status, a live invoice); the PATCH checks again.
  const block = s(so.pricesLockReason) || soPriceEditBlock(s(so.status), false);
  if (block) return bad(`${no}: ${block}`, 409);
  const stored = arr(so.items);
  const asked = arr(args.lines);
  if (!asked.length) return bad("Give lines: [{line (line number or product code), price (RM)}].");
  const edits: { id: string; basePriceSen: number }[] = [];
  const fields = [];
  for (const a of asked) {
    const key = s(a.line ?? a.line_no ?? a.product_code).trim();
    const hits = stored.filter((it) => s(it.lineNo) === key || s(it.productCode).toLowerCase() === key.toLowerCase() || s(it.id) === key);
    if (hits.length !== 1) return bad(hits.length ? `"${key}" matches ${hits.length} lines — give the line number.` : `${no} has no line "${key}". Lines: ${stored.map((it) => `${s(it.lineNo)} ${s(it.productCode)}`).join(", ")}.`);
    const sen = toSen(a.price);
    if (sen === null) return bad(`Line ${key}: give price in RM.`);
    const it = hits[0];
    edits.push({ id: s(it.id), basePriceSen: sen });
    fields.push({ label: `line ${s(it.lineNo)} ${s(it.productCode)} basePriceSen`, get: `items[id=${s(it.id)}].basePriceSen`, intended: sen, before: undefined as unknown });
  }
  const notes: string[] = [];
  const priced = repriceSoItems(stored as never, edits);
  if (!priced.ok) return bad(priced.error);
  if (!priced.changed.length) return bad("Those are already the prices.");
  for (const ch of priced.changed) notes.push(`Line ${ch.lineIndex + 1}: unit price RM ${(ch.oldUnitPriceSen / 100).toFixed(2)} -> RM ${(ch.unitPriceSen / 100).toFixed(2)}, line total -> RM ${(ch.lineTotalSen / 100).toFixed(2)}`);
  notes.push(`Order total -> RM ${(priced.subtotalSen / 100).toFixed(2)}. Reason kept with the price override: "${reason.slice(0, 200)}".`);
  return {
    ok: true,
    payload: { name: "propose_so_prices", module: "sales-orders", tier: "normal", requests: [{ method: "PATCH", path: `/api/sales-orders/${f.id}/prices`, body: { items: edits, reason: reason.slice(0, 500) } }], docs: [{ resource: "sales-orders", id: f.id, number: no, readPath: `/api/sales-orders/${f.id}`, fields }], title: `Change line prices on sales order ${no} (${s(so.customerName)}, ${s(so.status)}).`, notes },
    warnings: ["An invoice on this order blocks the change; the ERP checks that when you confirm."],
  };
}

// ── 6. service case fields + status ─────────────────────────────────────────

const CASE_FIELDS: Record<string, string> = {
  issue_description: "issueDescription",
  notes: "notes",
  root_cause_notes: "rootCauseNotes",
  prevention_action: "preventionAction",
  prevention_status: "preventionStatus",
  prevention_owner: "preventionOwner",
  external_ref: "externalRef",
  responsible_unit: "responsibleUnit",
};
const PREVENTION = ["PENDING", "IN_PROGRESS", "DONE", "NOT_NEEDED"];
const UNITS = ["PRODUCTION", "QC", "R_AND_D", "OFFICE", "TRANSPORT"];
const CASE_NEXT: Record<string, string[]> = { OPEN: ["IN_PROGRESS", "CLOSED", "CANCELLED"], IN_PROGRESS: ["CLOSED", "CANCELLED"], CLOSED: [], CANCELLED: ["OPEN", "IN_PROGRESS"] };

export async function buildCaseUpdate(deps: ChangeDeps, args: Obj): Promise<Built> {
  const f = await findDoc(deps, "service_case", args.number_or_id ?? args.number);
  if (!f.ok) return f;
  const kase = docOf(f.body);
  const no = s(kase.caseNo) || f.id;
  const body: Obj = {};
  const fields = [];
  for (const [arg, key] of Object.entries(CASE_FIELDS)) {
    if (args[arg] === undefined) continue;
    let v: string | null = s(args[arg]).trim();
    if (key === "preventionStatus" || key === "responsibleUnit") v = v.toUpperCase().replace(/[ &-]+/g, "_");
    if (key === "responsibleUnit" && v === "R_D") v = "R_AND_D";
    if (key === "preventionStatus" && !PREVENTION.includes(v)) return bad(`prevention_status must be one of ${PREVENTION.join(", ")}.`);
    if (key === "responsibleUnit" && v && !UNITS.includes(v)) return bad(`responsible_unit must be one of ${UNITS.join(", ")}.`);
    if (key === "responsibleUnit" && !v) v = null;
    if (typeof v === "string" && v.length > 4000) return bad(`${arg} is too long (at most 4000 characters).`);
    if (s(kase[key]) === s(v)) continue;
    body[key] = v;
    fields.push(field(key, key, v));
  }
  const requests = [];
  if (Object.keys(body).length) requests.push({ method: "PUT", path: `/api/service-cases/${f.id}`, body, extraKeys: Object.values(CASE_FIELDS) });
  if (args.status !== undefined) {
    const next = s(args.status).trim().toUpperCase().replace(/[ -]+/g, "_");
    const cur = s(kase.status);
    if (next !== cur) {
      if (!(CASE_NEXT[cur] ?? []).includes(next)) return bad(`${no} is ${cur}; it can move to ${(CASE_NEXT[cur] ?? []).join(", ") || "nothing"}.`, 409);
      fields.push(field("status", "status", next));
      requests.push({ method: "PUT", path: `/api/service-cases/${f.id}/status`, body: { status: next } });
    }
  }
  if (!requests.length) return bad("Nothing changes — every value given is already on the case.");
  const tier = requests.some((r) => s(obj(r.body).status) === "CANCELLED") ? "high" : "normal";
  return {
    ok: true,
    payload: { name: "propose_case_update", module: "service-cases", tier, requests, docs: [{ resource: "service-cases", id: f.id, number: no, readPath: `/api/service-cases/${f.id}`, fields }], title: `Update service case ${no} (${s(kase.customerName) || "customer"}, ${s(kase.status)}).` },
    warnings: [],
  };
}

// ── 7. PO supplier delivery date ────────────────────────────────────────────

export async function buildPoSupplierDate(deps: ChangeDeps, args: Obj): Promise<Built> {
  const f = await findDoc(deps, "purchase_order", args.number_or_id ?? args.number);
  if (!f.ok) return f;
  const po = docOf(f.body);
  const no = s(po.poNo) || f.id;
  if (s(po.status) === "CANCELLED") return bad(`${no} is cancelled.`, 409);
  const date = ymd(args.date);
  if (!date) return bad("Give the date the supplier gave, YYYY-MM-DD.");
  const pick = pickSupplierDateSlot(readSupplierDates(po), date, "next");
  if (!pick.ok) return bad(`${no}: ${pick.error}`, pick.status);
  if (pick.unchanged) return bad(`${no}: ${date} is already the latest supplier date.`);
  return {
    ok: true,
    payload: {
      name: "propose_po_supplier_date",
      module: "purchase-orders",
      tier: "normal",
      requests: [{ method: "POST", path: `/api/purchase-orders/${f.id}/supplier-date`, body: { date, slot: pick.slot } }],
      docs: [{ resource: "purchase-orders", id: f.id, number: no, readPath: `/api/purchase-orders/${f.id}`, fields: [field(supplierDateLabel(pick.slot), `supplierDate${pick.slot}`, date)] }],
      title: `Record the supplier's delivery date on purchase order ${no} (${s(po.supplierName) || "supplier"}; expected ${s(po.expectedDate).slice(0, 10) || "none"}). A recorded date is never overwritten.`,
    },
    warnings: [],
  };
}

// ── 8. delivery order (draft) ───────────────────────────────────────────────

export async function buildDeliveryOrder(deps: ChangeDeps, args: Obj): Promise<Built> {
  const wanted = Array.isArray(args.production_orders) ? (args.production_orders as unknown[]) : [];
  if (!wanted.length) return bad("Give production_orders: the production order numbers that go on this delivery.");
  if (wanted.length > 50) return bad("At most 50 production orders on one delivery order.");
  const ids: string[] = [];
  const shown: string[] = [];
  let soId = "";
  let soNo = "";
  let customer = "";
  for (const w of wanted) {
    const f = await findDoc(deps, "production_order", w);
    if (!f.ok) return f;
    const po = docOf(f.body);
    if (s(po.status) === "CANCELLED") return bad(`${s(po.poNo)} is cancelled.`, 409);
    if (soId && s(po.salesOrderId) !== soId) return bad("All production orders on one delivery order must be from one sales order — split them.");
    soId = s(po.salesOrderId);
    soNo = s(po.companySOId) || soNo;
    customer = s(po.customerName) || customer;
    if (!ids.includes(f.id)) ids.push(f.id);
    shown.push(`${s(po.poNo)} ${s(po.productCode)} ${s(po.productName)} × ${s(po.quantity) || 1} (${s(po.status)})`);
  }
  const body: Obj = { productionOrderIds: ids };
  if (args.delivery_date !== undefined) {
    const d = ymd(args.delivery_date);
    if (!d) return bad("Give delivery_date as YYYY-MM-DD.");
    body.deliveryDate = d;
  }
  if (s(args.remarks).trim()) body.remarks = s(args.remarks).trim().slice(0, 500);
  return {
    ok: true,
    payload: {
      name: "propose_delivery_order",
      module: "delivery-orders",
      tier: "normal",
      requests: [{ method: "POST", path: "/api/delivery-orders", body, extraKeys: ["productionOrderIds", "deliveryDate", "remarks"] }],
      docs: [{ resource: "delivery-orders", id: "", number: "", readPath: "", fields: [field("status", "status", "DRAFT"), field("salesOrder", "companySOId", soNo), field("lines", "items.length", ids.length), ...(body.deliveryDate ? [field("deliveryDate", "deliveryDate", body.deliveryDate)] : [])], createdBy: { request: 0, idAt: "id", numberAt: "doNo", readPath: "/api/delivery-orders/{id}" } }],
      title: `Create a DRAFT delivery order for ${soNo || "the sales order"} (${customer || "customer"}). Hub, address and lorry rate come from the order, as Pending Delivery does.`,
      notes: shown,
    },
    warnings: [],
  };
}

export const WRAPPERS: Record<string, (deps: ChangeDeps, args: Obj) => Promise<Built>> = {
  propose_production_date: buildProductionDate,
  propose_so_dates: buildSoDates,
  propose_sales_order: buildSalesOrder,
  propose_so_confirm: buildSoConfirm,
  propose_customer_price: buildCustomerPrice,
  propose_so_prices: buildSoPrices,
  propose_case_update: buildCaseUpdate,
  propose_po_supplier_date: buildPoSupplierDate,
  propose_delivery_order: buildDeliveryOrder,
  propose_job_card_complete: buildJobCardComplete,
  // owner 2026-12-15: approvals + public holidays (lib/mcp-approvals.ts)
  ...APPROVAL_WRAPPERS,
  // owner 2026-12-17 (PR L): a photo / PDF -> a draft document; a file attached to a record
  propose_from_document: buildFromDocument,
  propose_attachment: buildAttachment,
};

/** Which module switch each named tool needs (tools/list visibility). */
export const WRAPPER_MODULE: Record<string, string> = {
  propose_production_date: "production-orders",
  propose_so_dates: "sales-orders",
  propose_sales_order: "sales-orders",
  propose_so_confirm: "sales-orders",
  propose_customer_price: "customer-products",
  propose_so_prices: "sales-orders",
  propose_case_update: "service-cases",
  propose_po_supplier_date: "purchase-orders",
  propose_delivery_order: "delivery-orders",
  propose_job_card_complete: "production-orders",
  ...APPROVAL_WRAPPER_MODULE,
  // Several modules each (the document kind / target decides); "" = listed when any module is on, the module's own switch is checked at propose time.
  propose_from_document: "",
  propose_attachment: "",
};

export { getPath };
