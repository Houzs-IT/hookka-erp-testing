// ---------------------------------------------------------------------------
// mcp-doc-intake.ts — propose_from_document (owner 2026-12-17, PR L): a photo
// or PDF of a supplier invoice, a supplier DO or a customer PO, read by the
// AI app's own vision, becomes a DRAFT in Hookka:
//
//   supplier_invoice -> a DRAFT purchase invoice  (POST /api/purchase-invoices, high: money)
//   supplier_do      -> a DRAFT GRN               (POST /api/grn)
//   customer_po      -> a DRAFT sales order       (propose_sales_order's own builder)
//
// The AI sends what it read (party, number, date, PO number, lines). Here,
// as the person: the supplier / customer, the PO and every line are matched
// against the ERP, and everything that did not match is listed. Nothing is
// proposed while something is unmatched (unless the person says to leave
// those lines out). The draft then goes through the normal propose path at
// its normal tier: a purchase invoice is money, so it waits for the person's
// Approve in Hookka. Never posted, never approved here.
// ---------------------------------------------------------------------------
import type { ChangeDeps, ChangePayload, DocWatch } from "./mcp-change";

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const ymd = (v: unknown): string | null => {
  const t = String(v ?? "").trim().slice(0, 10);
  return YMD.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) ? t : null;
};
const toSen = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
  const t = String(v ?? "").replace(/rm/i, "").replace(/,/g, "").trim();
  return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null;
};

type Obj = Record<string, unknown>;
type Built = { ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number };
type Read = ChangeDeps["read"];

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());
const lc = (v: unknown) => s(v).toLowerCase();
const rowsOf = (body: unknown): Obj[] => (Array.isArray(obj(body).data) ? arr(obj(body).data) : Array.isArray(body) ? arr(body) : []);
const docOf = (body: unknown): Obj => {
  const b = obj(body);
  return b.data && typeof b.data === "object" && !Array.isArray(b.data) ? obj(b.data) : b;
};

export const DOC_KINDS = ["supplier_invoice", "supplier_do", "customer_po"] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export type DraftLine = { line: number; read: { code: string; description: string; qty: number | null; unitPriceRm: number | null }; matched: Obj | null; problem?: string };
export type Draft = {
  kind: DocKind;
  creates: string;
  party: { read: string; matched: Obj | null; problem?: string };
  documentNo: string;
  date: string | null;
  po?: { read: string; matched: Obj | null; problem?: string };
  lines: DraftLine[];
  unmatched: string[];
  /** The body, ready for the propose path, when everything matched (or the person said to leave the rest out). */
  ready: boolean;
};

const MAX_LINES = 50;

async function findParty(read: Read, kind: DocKind, q: string): Promise<{ matched: Obj | null; problem?: string; status?: number }> {
  const api = kind === "customer_po" ? "/api/customers" : "/api/suppliers";
  const label = kind === "customer_po" ? "customer" : "supplier";
  if (!q) return { matched: null, problem: `No ${label} name was read from the document.` };
  const r = await read(api, { search: q });
  if (r.status === 403) return { matched: null, problem: `You don't have access to ${label}s.`, status: 403 };
  const rows = rowsOf(r.body);
  const exact = rows.filter((x) => lc(x.code) === lc(q) || lc(x.name) === lc(q));
  const hit = exact.length === 1 ? exact[0] : rows.length === 1 ? rows[0] : null;
  if (!hit) return { matched: null, problem: rows.length ? `"${q}" matches ${rows.length} ${label}s (${rows.slice(0, 5).map((x) => `${s(x.code)} ${s(x.name)}`.trim()).join(", ")}): say which.` : `No ${label} matches "${q}".` };
  return { matched: { id: s(hit.id), code: s(hit.code), name: s(hit.name) } };
}

/** The PO a supplier document refers to, as the person, with its lines. */
async function findPo(read: Read, poNo: string, supplierId: string): Promise<{ matched: Obj | null; lines: Obj[]; problem?: string }> {
  const r = await read("/api/purchase-orders", { search: poNo });
  if (r.status === 403) return { matched: null, lines: [], problem: "You don't have access to purchase orders." };
  const hit = rowsOf(r.body).find((x) => lc(x.poNo ?? x.poNumber ?? x.number) === lc(poNo));
  if (!hit) return { matched: null, lines: [], problem: `No purchase order ${poNo}.` };
  if (supplierId && s(hit.supplierId) && s(hit.supplierId) !== supplierId) return { matched: null, lines: [], problem: `${poNo} is for another supplier.` };
  const one = await read(`/api/purchase-orders/${encodeURIComponent(s(hit.id))}`);
  const doc = one.status === 200 ? docOf(one.body) : hit;
  return { matched: { id: s(hit.id), poNo: s(hit.poNo ?? hit.poNumber ?? poNo), status: s(hit.status) }, lines: arr(doc.items ?? doc.lines) };
}

/** Read the document's party, PO and lines against the ERP as the person. No write, no proposal. */
export async function draftFromDocument(read: Read, args: Obj): Promise<{ ok: true; draft: Draft } | { ok: false; error: string; status: number }> {
  const kind = s(args.kind) as DocKind;
  if (!(DOC_KINDS as readonly string[]).includes(kind)) return { ok: false, error: `kind must be one of ${DOC_KINDS.join(", ")}.`, status: 400 };
  const raw = Array.isArray(args.lines) ? arr(args.lines) : [];
  if (!raw.length) return { ok: false, error: "Give the lines read from the document: lines [{code, description, qty, unit_price_rm}].", status: 400 };
  if (raw.length > MAX_LINES) return { ok: false, error: `At most ${MAX_LINES} lines; split the document.`, status: 400 };
  const date = args.date === undefined || args.date === "" ? null : ymd(args.date);
  if (args.date && !date) return { ok: false, error: "Give date as YYYY-MM-DD.", status: 400 };
  const party = await findParty(read, kind, s(args.party).slice(0, 120));
  if (party.status === 403) return { ok: false, error: party.problem ?? "No access.", status: 403 };
  const draft: Draft = {
    kind,
    creates: kind === "supplier_invoice" ? "a DRAFT purchase invoice" : kind === "supplier_do" ? "a DRAFT goods receipt (GRN)" : "a DRAFT sales order",
    party: { read: s(args.party).slice(0, 120), matched: party.matched, ...(party.problem ? { problem: party.problem } : {}) },
    documentNo: s(args.document_no).slice(0, 60),
    date,
    lines: [],
    unmatched: [],
    ready: false,
  };
  if (party.problem) draft.unmatched.push(`${kind === "customer_po" ? "customer" : "supplier"}: ${party.problem}`);
  let poLines: Obj[] = [];
  const poNo = s(args.po_number).slice(0, 60);
  if (kind !== "customer_po" && poNo) {
    const po = await findPo(read, poNo, s(party.matched?.id));
    draft.po = { read: poNo, matched: po.matched, ...(po.problem ? { problem: po.problem } : {}) };
    if (po.problem) draft.unmatched.push(`purchase order: ${po.problem}`);
    poLines = po.lines;
  }
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i];
    const code = s(it.code ?? it.product_code ?? it.material_code).slice(0, 60);
    const description = s(it.description ?? it.name).slice(0, 120);
    const qtyN = Number(it.qty ?? it.quantity);
    const qty = Number.isFinite(qtyN) && qtyN > 0 && qtyN <= 100000 ? qtyN : null;
    const price = it.unit_price_rm === undefined || it.unit_price_rm === null || it.unit_price_rm === "" ? null : toSen(it.unit_price_rm);
    const line: DraftLine = { line: i + 1, read: { code, description, qty, unitPriceRm: price === null ? null : price / 100 }, matched: null };
    if (qty === null) line.problem = "no readable quantity";
    else if (kind === "supplier_invoice" && price === null) line.problem = "no readable unit price";
    else if (kind === "customer_po") {
      if (!code) line.problem = "no product code read";
      else {
        const pr = await read("/api/products", { search: code });
        const p = rowsOf(pr.body).find((x) => lc(x.code) === lc(code));
        if (p) line.matched = { productCode: s(p.code), productName: s(p.name) };
        else line.problem = pr.status === 403 ? "no access to products" : `no product with code ${code}`;
      }
    } else {
      const onPo = poLines.find((x) => (code && (lc(x.materialCode) === lc(code) || lc(x.supplierSku) === lc(code))) || (!!description && lc(x.materialName) === lc(description)));
      if (onPo) line.matched = { materialCode: s(onPo.materialCode), materialName: s(onPo.materialName), poItemId: s(onPo.id) || undefined };
      else if (code || description) {
        const rr = await read("/api/raw-materials", { search: code || description });
        const m = rowsOf(rr.body).find((x) => (code && (lc(x.code ?? x.materialCode) === lc(code))) || (!!description && lc(x.name ?? x.materialName) === lc(description)));
        if (m) line.matched = { materialCode: s(m.code ?? m.materialCode), materialName: s(m.name ?? m.materialName) };
        else line.problem = rr.status === 403 ? "no access to raw materials" : `no material matches ${code || description}${poLines.length ? " (not on the PO either)" : ""}`;
      } else line.problem = "no code or description read";
    }
    if (line.problem) draft.unmatched.push(`line ${i + 1}: ${line.problem}`);
    draft.lines.push(line);
  }
  const skip = args.skip_unmatched_lines === true;
  const headerOk = !party.problem && !draft.po?.problem;
  const someLine = draft.lines.some((l) => l.matched);
  draft.ready = headerOk && someLine && (skip || draft.lines.every((l) => l.matched));
  return { ok: true, draft };
}

const field = (label: string, get: string, intended: unknown) => ({ label, get, intended, before: undefined as unknown });

/** The named change tool (WRAPPERS): the draft, then the create request at the route's own tier. */
export async function buildFromDocument(deps: ChangeDeps, args: Obj): Promise<Built> {
  const d = await draftFromDocument(deps.read, args);
  if (!d.ok) return d;
  const dr = d.draft;
  if (!dr.ready) return { ok: false, error: `Not proposed: ${dr.unmatched.join("; ") || "nothing matched"}. Fix these (or pass skip_unmatched_lines: true to leave unmatched lines out).`, status: 422 };
  const lines = dr.lines.filter((l) => l.matched);
  const left = dr.lines.length - lines.length;
  const warnings = left ? [`${left} unmatched line(s) left out: ${dr.unmatched.filter((u) => u.startsWith("line")).join("; ")}.`] : [];
  const party = obj(dr.party.matched);
  if (dr.kind === "customer_po") {
    const { buildSalesOrder } = await import("./mcp-change-wrappers");
    return buildSalesOrder(deps, {
      customer: s(party.id) || s(party.code),
      items: lines.map((l) => ({ product_code: s(obj(l.matched).productCode), quantity: l.read.qty })),
      ...(dr.documentNo ? { customer_po: dr.documentNo } : {}),
      hub: args.hub,
      reference: "Drafted from a customer PO by the AI connector",
    }).then((b) => (b.ok ? { ...b, payload: { ...b.payload, name: "propose_from_document" }, warnings: [...warnings, ...b.warnings] } : b));
  }
  const po = obj(dr.po?.matched);
  if (dr.kind === "supplier_invoice") {
    const items = lines.map((l) => ({ materialCode: s(obj(l.matched).materialCode), materialName: s(obj(l.matched).materialName), qty: l.read.qty, unitPriceSen: Math.round((l.read.unitPriceRm ?? 0) * 100) }));
    const body: Obj = { supplierId: s(party.id), supplierName: s(party.name), supplierInvoiceNo: dr.documentNo, status: "DRAFT", items, remarks: "Drafted from a supplier invoice by the AI connector" };
    if (dr.date) body.invoiceDate = dr.date;
    if (po.id) body.purchaseOrderId = s(po.id);
    const totalSen = items.reduce((t, x) => t + Math.round(Number(x.qty) * x.unitPriceSen), 0);
    const doc: DocWatch = { resource: "purchase-invoices", id: "", number: "", readPath: "", fields: [field("status", "status", "DRAFT"), field("supplier", "supplierName", s(party.name)), field("supplierInvoiceNo", "supplierInvoiceNo", dr.documentNo), field("lines", "items.length", items.length)], createdBy: { request: 0, idAt: "id", numberAt: "piNo", readPath: "/api/purchase-invoices/{id}" } };
    return {
      ok: true,
      payload: {
        name: "propose_from_document",
        module: "purchase-invoices",
        tier: "high",
        requests: [{ method: "POST", path: "/api/purchase-invoices", body }],
        docs: [doc],
        title: `Create a DRAFT purchase invoice from supplier invoice ${dr.documentNo || "(no number read)"} of ${s(party.name)}: ${items.length} line(s), RM ${(totalSen / 100).toFixed(2)} before tax${po.poNo ? `, against ${s(po.poNo)}` : ""}. It stays a draft until someone posts it in the ERP.`,
        notes: lines.map((l) => `${l.line}. ${s(obj(l.matched).materialCode)} ${s(obj(l.matched).materialName)} × ${l.read.qty} @ RM ${(l.read.unitPriceRm ?? 0).toFixed(2)}`),
      },
      warnings,
    };
  }
  const items = lines.map((l) => {
    const m = obj(l.matched);
    return { ...(po.id ? { poId: s(po.id) } : {}), ...(m.poItemId ? { poItemId: s(m.poItemId) } : {}), materialCode: s(m.materialCode), materialName: s(m.materialName), receivedQty: l.read.qty, acceptedQty: l.read.qty };
  });
  const body: Obj = { supplierId: s(party.id), supplierName: s(party.name), supplierDoNo: dr.documentNo, status: "DRAFT", items, notes: "Drafted from a supplier DO by the AI connector" };
  if (dr.date) body.receiveDate = dr.date;
  if (po.id) body.poId = s(po.id);
  // The number is already on a receipt of this supplier: said in the summary, and the person's yes receives it anyway.
  let twice = "";
  if (dr.documentNo) {
    const r = await deps.read("/api/grn/supplier-do-check", { supplierId: s(party.id), no: dr.documentNo });
    const said = s(obj(obj(r.body).data).warning);
    if (said) {
      twice = ` WARNING: ${said}. Say yes only if this is another delivery or order under the same supplier DO.`;
      body.receiveAnyway = true;
    }
  }
  const doc: DocWatch = { resource: "grn", id: "", number: "", readPath: "", fields: [field("status", "status", "DRAFT"), field("supplier", "supplierName", s(party.name)), field("supplierDoNo", "supplier_do_no", dr.documentNo), field("lines", "items.length", items.length)], createdBy: { request: 0, idAt: "id", numberAt: "grnNumber", readPath: "/api/grn/{id}" } };
  return {
    ok: true,
    payload: {
      name: "propose_from_document",
      module: "grn",
      tier: "normal",
      requests: [{ method: "POST", path: "/api/grn", body }],
      docs: [doc],
      title: `Create a DRAFT goods receipt from supplier DO ${dr.documentNo || "(no number read)"} of ${s(party.name)}: ${items.length} line(s)${po.poNo ? `, against ${s(po.poNo)}` : ""}. Stock moves only when someone receives it in the ERP.${twice}`,
      notes: lines.map((l) => `${l.line}. ${s(obj(l.matched).materialCode)} ${s(obj(l.matched).materialName)} × ${l.read.qty}`),
    },
    warnings,
  };
}

export const PROPOSE_FROM_DOCUMENT_TOOL = {
  name: "propose_from_document",
  title: "Turn a photo / PDF of an invoice, DO or PO into a DRAFT (needs the person's yes)",
  description:
    "The person gave you a photo or PDF of a document. Read it yourself, then send what you read: kind (supplier_invoice -> a DRAFT purchase invoice; supplier_do -> a DRAFT GRN; customer_po -> a DRAFT sales order), party (the supplier or customer as printed), document_no, date (YYYY-MM-DD), po_number (the PO it refers to, for supplier documents) and lines [{code, description, qty, unit_price_rm}]. The ERP matches the party, PO and every line as the person and lists what did not match; nothing is proposed until everything matches (or skip_unmatched_lines: true). The reply shows the draft and, when ready, a confirmationId: show the summary and only call confirm_action after the person says yes. A purchase invoice is money, so it then waits for their Approve in Hookka. Always a draft: never posted or approved.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...DOC_KINDS] },
      party: { type: "string", description: "Supplier or customer name / code as printed" },
      document_no: { type: "string", description: "The document's own number (supplier invoice no, supplier DO no, customer PO no)" },
      hub: { type: "string", description: "customer_po only: short name or code of the delivery hub printed on the PO. Leave it out when none is printed; never guess" },
      date: { type: "string", description: "The document date, YYYY-MM-DD" },
      po_number: { type: "string", description: "Our PO number printed on a supplier invoice / DO" },
      lines: {
        type: "array",
        items: {
          type: "object",
          properties: { code: { type: "string" }, description: { type: "string" }, qty: { type: "number" }, unit_price_rm: { type: "number" } },
          additionalProperties: false,
        },
      },
      skip_unmatched_lines: { type: "boolean", description: "Leave unmatched lines out (only when the person says so)" },
    },
    required: ["kind", "party", "lines"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};
