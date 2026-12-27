// ---------------------------------------------------------------------------
// D1-backed credit-notes route.
//
// Mirrors the old src/api/routes/credit-notes.ts shape so the SPA frontend
// doesn't need any changes. The `items` column is stored as JSON TEXT in D1
// and is parsed back to an array of line items on read / stringified on write.
//
// GET / returns { success, data, total } — note the extra `total` field that
// the frontend expects (same for debit-notes).
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { idempotent } from "../lib/idempotency";
import { saveWithNumber } from "../lib/monthly-number";
import { freshReads } from "../lib/db-reads";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import { buildJournalEntryStatements } from "../lib/journal-hash";
import { ClosedYearError } from "../lib/fiscal";
import { nextSelfNumber } from "../lib/doc-number-service";
import {
  buildCreditNoteLedgerLegs,
  buildNoteUnpostStatements,
  invoiceAfterNoteReversal,
  isNoteStatusMoved,
  noteLedgerSourceType,
  noteStatusGuard,
} from "../lib/note-ledger";
import { actorName } from "../lib/actor-name";
import { ensureDeliveryReturnTables } from "../lib/delivery-return-create";
import {
  CREDIT_NOTE_REASONS,
  noteDeleteStatement,
  noteDraftOnly,
  noteIsDeleted,
  notDeletedSql,
  parseNoteItems,
  resolveNoteDate,
} from "../lib/note-edit";
import { priceReturnLines, type InvoiceLineOfReturn, type InvoiceOfReturn, type ReturnLine } from "../../lib/cn-from-return";
import { todayYmdMY } from "../../lib/utils";
import { cnInvoiceLabel, parseCnAllocations, planCnAllocations, type CnAllocInput, type CnAllocInvoice, type CnPart } from "../../lib/cn-allocation-plan";
import { cnAllocationStatements, ensureCnAllocations, loadCnParts, loadCnPartsByNote } from "../lib/cn-allocations";
import { capList } from "../lib/list-cap";

const app = new Hono<Env>();

type CreditNoteRow = {
  id: string;
  noteNumber: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
  date: string;
  reason: string | null;
  reasonDetail: string | null;
  totalAmount: number;
  status: string | null;
  approvedBy: string | null;
  items: string | null;
};

// PR 0 (2026-05-20, owner-confirmed) — rename to make the unit explicit.
// Original `unitPrice` / `total` were ambiguous — frontend stored in sen
// but the API accepted either sen or RM-decimal silently, so a caller
// posting `unitPrice: 4800.00` (meaning RM 4800) would land RM 48 in the
// outstandingSen cascade (100× off). New names force the unit at the
// contract surface, and the POST handler now validates the value is an
// integer (decimal RM values get rejected at the boundary).
type CNItem = {
  description: string;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
};

// Backward-compat shape for reading legacy CN rows whose JSON was written
// before the rename. Read-only — never written back in this shape.
type LegacyCNItem = {
  description: string;
  quantity: number;
  unitPrice?: number;
  total?: number;
  unitPriceSen?: number;
  totalSen?: number;
};

function parseItems(raw: string | null): CNItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LegacyCNItem[];
    // Promote legacy {unitPrice, total} → {unitPriceSen, totalSen}. The
    // numeric value is already in sen on every existing row (the column
    // total_amount is integer sen and items JSON mirrored that), the
    // rename is name-only.
    return parsed.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPriceSen: item.unitPriceSen ?? item.unitPrice ?? 0,
      totalSen: item.totalSen ?? item.total ?? 0,
    }));
  } catch {
    return [];
  }
}

function rowToCreditNote(row: CreditNoteRow, parts?: CnPart[]) {
  return {
    // The invoices this note credits and how much on each (owner 2026-12-07);
    // one entry for a single-invoice note.
    allocations: parts && parts.length
      ? parts
      : row.invoiceId
        ? [{ invoiceId: row.invoiceId, invoiceNo: row.invoiceNumber ?? "", amountSen: Number(row.totalAmount) || 0 }]
        : [],
    id: row.id,
    noteNumber: row.noteNumber,
    invoiceId: row.invoiceId ?? "",
    invoiceNumber: row.invoiceNumber ?? "",
    customerId: row.customerId,
    customerName: row.customerName,
    date: row.date,
    reason: row.reason ?? "OTHER",
    reasonDetail: row.reasonDetail ?? "",
    items: parseItems(row.items),
    totalAmount: row.totalAmount,
    status: row.status ?? "DRAFT",
    approvedBy: row.approvedBy,
  };
}

function genId(): string {
  return `cn-${crypto.randomUUID().slice(0, 8)}`;
}

// A credit note is considered "issued" (i.e. applied against the invoice)
// when it's in any terminal-ish state. The D1 schema only has DRAFT /
// APPROVED / POSTED — treat both APPROVED and POSTED as issued. DRAFT is
// pending and does not mutate the invoice.
function isIssuedStatus(status: string | null | undefined): boolean {
  return status === "APPROVED" || status === "POSTED";
}

// A note only moves an issued invoice (owner 2026-10-17): the draft /
// cancelled check lives in planCnAllocations (checkIssued), per invoice.

// Compose the statements that apply a CN's amount against the linked
// invoice:
//   * totalSen / subtotalSen are reduced by the CN's amountSen (floored at 0);
//   * paidAmount is left alone (we never over-credit);
//   * status is re-evaluated:
//       paidAmount >= new totalSen  → PAID
//       paidAmount >  0             → PARTIAL_PAID
//       (else retain existing status)
//
// Returns [] when the CN has no linked invoice or when amountSen <= 0.
async function buildInvoiceCascadeForCN(
  db: D1Database,
  invoiceId: string,
  amountSen: number,
  nowIso: string,
): Promise<D1PreparedStatement[]> {
  if (!invoiceId || amountSen <= 0) return [];
  const inv = await db
    .prepare(
      "SELECT id, totalSen, subtotalSen, paidAmount, status FROM invoices WHERE id = ?",
    )
    .bind(invoiceId)
    .first<{
      id: string;
      totalSen: number;
      subtotalSen: number;
      paidAmount: number;
      status: string;
    }>();
  if (!inv) return [];

  const newTotal = Math.max(0, inv.totalSen - amountSen);
  const newSubtotal = Math.max(0, inv.subtotalSen - amountSen);
  // paidAmount stays as-is — a credit note does NOT convert into a payment.
  const nextStatus =
    inv.paidAmount >= newTotal && newTotal >= 0 && inv.paidAmount > 0
      ? "PAID"
      : inv.paidAmount > 0
        ? "PARTIAL_PAID"
        : inv.status;

  return [
    db
      .prepare(
        `UPDATE invoices
            SET totalSen = ?, subtotalSen = ?, status = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(newTotal, newSubtotal, nextStatus, nowIso, invoiceId),
  ];
}

/** The invoices a set of allocations names, in the shape the planner checks. */
async function loadAllocInvoices(db: D1Database, ids: readonly string[], orgId?: string): Promise<Map<string, CnAllocInvoice & Record<string, unknown>>> {
  const out = new Map<string, CnAllocInvoice & Record<string, unknown>>();
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return out;
  const rows =
    (
      await db
        .prepare(
          `SELECT id, invoiceNo, customerId, customerName, customerState,
                  customerAddress, attention, customerPhone, totalSen, paidAmount, status, invoiceDate, orgId
             FROM invoices WHERE id IN (${uniq.map(() => "?").join(",")})${orgId ? " AND orgId = ?" : ""}`,
        )
        .bind(...uniq, ...(orgId ? [orgId] : []))
        .all<Record<string, unknown>>()
    ).results ?? [];
  for (const r of rows) {
    out.set(String(r.id), {
      ...r,
      id: String(r.id),
      invoiceNo: String(r.invoiceNo ?? r.invoice_no ?? ""),
      customerId: String(r.customerId ?? r.customer_id ?? ""),
      status: String(r.status ?? ""),
      totalSen: Number(r.totalSen ?? r.total_sen) || 0,
      paidAmount: Number(r.paidAmount ?? r.paid_amount) || 0,
    });
  }
  return out;
}

async function nextCNNo(db: D1Database): Promise<string> {
  // CN-YYMM-NNN sequential. Bug fix 2026-04-28: previous Math.random()*900+100
  // collision-prone and not monotonic. Pulls max-existing-suffix+1 in the
  // (year, month) bucket so new credit notes always increment. The prefix is
  // Settings' (Document Numbering, 2026-10-20) — nextSelfNumber.
  return nextSelfNumber(db, "CN");
}

// GET /api/credit-notes — list all
app.get("/", async (c) => {
  // RBAC gate (P3.3-followup) — credit-notes:read.
  const denied = await requirePermission(c, "credit-notes", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  // A deleted note is hidden from the list (DELETE /:id keeps the row).
  const res = await c.var.DB.prepare(
    `SELECT * FROM credit_notes WHERE orgId = ? AND ${notDeletedSql("credit_note", "credit_notes")} ORDER BY date DESC`,
  )
    .bind(orgId)
    .all<CreditNoteRow>();
  const rows = res.results ?? [];
  const partsByNote = await loadCnPartsByNote(c.var.DB, rows.map((r) => r.id));
  const data = rows.map((r) => rowToCreditNote(r, partsByNote.get(r.id)));
  return c.json({ success: true, data, total: data.length });
});

// ---------------------------------------------------------------------------
// GET /api/credit-notes/from-returns[?returnId=] — the delivery returns a
// credit note can be raised from (owner 2026-10-17, Finance v2: "create a
// Credit Note from a Delivery Return"). Each return with its customer, the
// invoice that billed its delivery order and its returned lines priced from
// that invoice (priceReturnLines). A return already turned into a note
// carries it — linked by delivery_return_id, or, for notes raised before the
// link existed, by the "Delivery Return <no>" detail the old prefill wrote.
// Read-only.
// ---------------------------------------------------------------------------
app.get("/from-returns", async (c) => {
  const denied = await requirePermission(c, "credit-notes", "create");
  if (denied) return denied;
  const db = c.var.DB;
  await ensureDeliveryReturnTables(db);
  const orgId = getOrgId(c);
  const returnId = c.req.query("returnId") || "";
  const heads = capList(c, (await db.prepare(
    `SELECT id, return_no, delivery_order_id, customer_id, customer_name, status, returned_at, created_at
       FROM delivery_returns WHERE org_id = ? AND status <> 'CANCELLED'${returnId ? " AND id = ?" : ""}
      ORDER BY created_at DESC LIMIT 201`,
  ).bind(...(returnId ? [orgId, returnId] : [orgId])).all<Record<string, unknown>>()).results, 200);
  if (!heads.length) return c.json({ success: true, data: [] });
  const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");
  const str = (r: Record<string, unknown>, a: string, b: string) => String((r[a] ?? r[b]) ?? "");
  const ids = heads.map((h) => String(h.id));
  const doIds = [...new Set(heads.map((h) => str(h, "deliveryOrderId", "delivery_order_id")).filter(Boolean))];
  const [itemRes, invRes, cnRes] = await Promise.all([
    db.prepare(
      `SELECT delivery_return_id, production_order_id, product_code, product_name, quantity
         FROM delivery_return_items WHERE delivery_return_id IN (${marks(ids.length)})`,
    ).bind(...ids).all<Record<string, unknown>>(),
    doIds.length
      ? db.prepare(
          `SELECT id, invoiceNo, totalSen, paidAmount, delivery_order_id FROM invoices
            WHERE delivery_order_id IN (${marks(doIds.length)}) AND status NOT IN ('DRAFT','CANCELLED')`,
        ).bind(...doIds).all<Record<string, unknown>>()
      : Promise.resolve({ results: [] as Record<string, unknown>[] }),
    // A deleted note frees its return for a new one.
    db.prepare(`SELECT * FROM credit_notes WHERE ${notDeletedSql("credit_note", "credit_notes")}`).all<Record<string, unknown>>(),
  ]);
  const invRows = invRes.results ?? [];
  const invIds = invRows.map((r) => String(r.id));
  // production_order_id on invoice lines is runtime-ensured elsewhere; an
  // engine without it simply prices nothing.
  const lineRows = invIds.length
    ? ((await db.prepare(
        `SELECT invoice_id, production_order_id, quantity, total_sen FROM invoice_items WHERE invoice_id IN (${marks(invIds.length)})`,
      ).bind(...invIds).all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] }))).results ?? [])
    : [];
  const invLines: InvoiceLineOfReturn[] = lineRows.map((l) => ({
    invoiceId: str(l, "invoiceId", "invoice_id"),
    productionOrderId: str(l, "productionOrderId", "production_order_id") || null,
    quantity: Number(l.quantity) || 0,
    totalSen: Math.round(Number(l.totalSen ?? l.total_sen) || 0),
  }));
  const notes = cnRes.results ?? [];
  const data = heads.map((h) => {
    const id = String(h.id);
    const returnNo = str(h, "returnNo", "return_no");
    const doId = str(h, "deliveryOrderId", "delivery_order_id");
    const invoices: InvoiceOfReturn[] = invRows
      .filter((r) => str(r, "deliveryOrderId", "delivery_order_id") === doId)
      .map((r) => ({
        id: String(r.id),
        invoiceNo: str(r, "invoiceNo", "invoice_no"),
        outstandingSen: Math.max(0, Math.round(Number(r.totalSen ?? r.total_sen) || 0) - Math.round(Number(r.paidAmount ?? r.paid_amount) || 0)),
      }));
    const lines: ReturnLine[] = (itemRes.results ?? [])
      .filter((i) => str(i, "deliveryReturnId", "delivery_return_id") === id)
      .map((i) => ({
        productionOrderId: str(i, "productionOrderId", "production_order_id") || null,
        productCode: str(i, "productCode", "product_code"),
        productName: str(i, "productName", "product_name"),
        quantity: Number(i.quantity) || 0,
      }));
    const draft = priceReturnLines(lines, invoices, invLines);
    const note = notes.find((n) => str(n, "deliveryReturnId", "delivery_return_id") === id)
      ?? (returnNo ? notes.find((n) => str(n, "reasonDetail", "reason_detail").trim() === `Delivery Return ${returnNo}`) : undefined);
    return {
      id, returnNo,
      date: (str(h, "returnedAt", "returned_at") || str(h, "createdAt", "created_at")).slice(0, 10),
      customerId: str(h, "customerId", "customer_id"),
      customerName: str(h, "customerName", "customer_name"),
      status: str(h, "status", "status"),
      ...draft,
      creditNote: note ? { id: String(note.id), noteNumber: str(note, "noteNumber", "note_number") } : null,
    };
  });
  return c.json({ success: true, data });
});

// The link from a note to the return it was raised from (2026-10-17).
// Self-applied before the first write; the flag is set only once it exists.
let cnReturnColEnsured = false;
async function ensureCreditNoteReturnColumn(db: Env["Variables"]["DB"]): Promise<void> {
  if (cnReturnColEnsured) return;
  await db.prepare("ALTER TABLE credit_notes ADD COLUMN IF NOT EXISTS delivery_return_id TEXT").run();
  cnReturnColEnsured = true;
}

// POST /api/credit-notes — create
app.post("/", idempotent(), async (c) => {
  // RBAC gate (P3.3-followup) — credit-notes:create.
  const denied = await requirePermission(c, "credit-notes", "create");
  if (denied) return denied;
  try {
    const body = await c.req.json();
    const { reason, reasonDetail, items } = body;
    // One note may credit several invoices of one customer (owner
    // 2026-12-07): `allocations` [{ invoiceId, amountSen }]. Without it the
    // note credits `invoiceId` for its whole total, as before.
    const allocReq = parseCnAllocations(body.allocations);
    if (allocReq && "error" in allocReq) return c.json({ success: false, error: allocReq.error }, 400);
    const invoiceId: string = allocReq?.length ? allocReq[0].invoiceId : String(body.invoiceId ?? "");
    // A note raised from a delivery return (2026-10-17): one note per return.
    const deliveryReturnId = typeof body.deliveryReturnId === "string" ? body.deliveryReturnId.trim() : "";
    await ensureCreditNoteReturnColumn(c.var.DB);
    const noteOfReturn = (db: D1Database) =>
      db.prepare(`SELECT noteNumber FROM credit_notes WHERE delivery_return_id = ? AND ${notDeletedSql("credit_note", "credit_notes")}`)
        .bind(deliveryReturnId).first<{ noteNumber?: string; note_number?: string }>();
    if (deliveryReturnId) {
      const used = await noteOfReturn(c.var.DB);
      if (used) {
        return c.json({ success: false, error: `This delivery return already has credit note ${used.noteNumber ?? used.note_number ?? ""}.` }, 409);
      }
    }
    if (!invoiceId || !reason || !items || items.length === 0) {
      return c.json(
        {
          success: false,
          error: "invoiceId, reason, and items are required",
        },
        400,
      );
    }
    // The customer block is snapshotted from the (first) invoice (PR 5).
    const allocInvoices = await loadAllocInvoices(
      c.var.DB,
      allocReq?.length ? allocReq.map((a) => a.invoiceId) : [invoiceId],
    );
    const invoice = allocInvoices.get(invoiceId) as
      | (CnAllocInvoice & {
          invoiceDate?: string | null;
          invoice_date?: string | null;
          customerName: string;
          customerState: string | null;
          customerAddress: string | null;
          attention: string | null;
          customerPhone: string | null;
        })
      | undefined;
    if (!invoice) {
      return c.json({ success: false, error: "Invoice not found" }, 404);
    }

    // PR 0 (2026-05-20) — require unitPriceSen and validate it's an integer.
    // Original code accepted `unitPrice` with no validation, so a caller
    // sending RM-decimal (e.g. 4800.00) would land 4800 in outstandingSen
    // = RM 48 instead of RM 4800 (100× discrepancy). Frontend was already
    // storing in sen; this just makes the contract explicit and fails
    // closed when a caller forgets.
    const rawItems = items as Array<{
      description?: string;
      quantity?: number;
      unitPriceSen?: number;
      unitPrice?: number; // legacy — rejected below if used
    }>;
    const parsedItems: CNItem[] = [];
    for (const item of rawItems) {
      if (item.unitPriceSen === undefined && item.unitPrice !== undefined) {
        return c.json(
          {
            success: false,
            error: `Credit note item must send 'unitPriceSen' (integer sen), not 'unitPrice'. Use Math.round(rm * 100) on the client.`,
          },
          400,
        );
      }
      const unitPriceSen = Number(item.unitPriceSen);
      if (!Number.isInteger(unitPriceSen) || unitPriceSen < 0) {
        return c.json(
          {
            success: false,
            error: `Credit note unitPriceSen must be a non-negative integer (got ${item.unitPriceSen}). Convert RM to sen with Math.round(rm * 100).`,
          },
          400,
        );
      }
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return c.json(
          {
            success: false,
            error: `Credit note quantity must be > 0 (got ${item.quantity}).`,
          },
          400,
        );
      }
      parsedItems.push({
        description: String(item.description ?? ""),
        quantity,
        unitPriceSen,
        totalSen: quantity * unitPriceSen,
      });
    }
    const totalAmount = parsedItems.reduce((sum, item) => sum + item.totalSen, 0);

    const id = genId();
    const readNextNoteNumber = () => nextCNNo(c.var.DB);
    const noteNumber = await readNextNoteNumber();
    // The note's own date (owner 2026-11-17): blank = today.
    const latestInvDate = [...allocInvoices.values()]
      .map((v) => String(v.invoiceDate ?? v.invoice_date ?? "").slice(0, 10))
      .sort()
      .pop() ?? (invoice.invoiceDate ?? invoice.invoice_date);
    const dated = resolveNoteDate(body.date, latestInvDate, todayYmdMY(), "Credit note");
    if ("error" in dated) return c.json({ success: false, error: dated.error }, 400);
    const date = dated.date;
    const now = new Date().toISOString();

    // Allow the client to create a CN already in APPROVED/POSTED (e.g. from
    // an admin tool). If so, apply the invoice cascade atomically with the
    // insert. DRAFT CNs skip the cascade — they mutate nothing.
    const requestedStatus =
      typeof body.status === "string" &&
      ["DRAFT", "APPROVED", "POSTED"].includes(body.status)
        ? (body.status as string)
        : "DRAFT";
    // Who approved is the signed-in user, never a name the request typed.
    const approvedBy = isIssuedStatus(requestedStatus) ? await actorName(c) : null;
    // Each invoice: issued (when the note is), and its part within what is
    // still uncollected on it — an oversized part would floor the invoice at
    // 0 yet strip the FULL amount off customer A/R (Phase 1, 2026-06).
    const allocs: CnAllocInput[] = allocReq?.length ? allocReq : [{ invoiceId, amountSen: totalAmount }];
    const plan = planCnAllocations(allocs, [...allocInvoices.values()], totalAmount, {
      checkIssued: isIssuedStatus(requestedStatus),
    });
    if ("error" in plan) {
      const status = /draft|cancelled/.test(plan.error) ? 409 : 400;
      return c.json({ success: false, error: plan.error }, status);
    }
    const parts = plan.parts;
    if (deliveryReturnId && parts.length > 1) {
      return c.json({ success: false, error: "A credit note from a delivery return credits that return's one invoice." }, 400);
    }
    if (parts.length > 1) await ensureCnAllocations(c.var.DB);

    const insertNote = (no: string) =>
      c.var.DB.prepare(
        // PR 5 — INSERT carries customerState / customerAddress /
        // attention / customerPhone snapshotted from the invoice.
        `INSERT INTO credit_notes (id, noteNumber, invoiceId, invoiceNumber, customerId,
           customerName, customerState, customerAddress, attention, customerPhone,
           date, reason, reasonDetail, totalAmount, status, approvedBy, items, delivery_return_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        no,
        invoice.id,
        cnInvoiceLabel(parts),
        invoice.customerId,
        invoice.customerName,
        invoice.customerState,
        invoice.customerAddress,
        invoice.attention,
        invoice.customerPhone,
        date,
        reason,
        reasonDetail || "",
        totalAmount,
        requestedStatus,
        approvedBy,
        JSON.stringify(parsedItems),
        deliveryReturnId || null,
      );
    const statements: D1PreparedStatement[] = [];
    if (parts.length > 1) statements.push(...cnAllocationStatements(c.var.DB, id, parts, getOrgId(c), now));
    // The return points back at its note, so its page shows "Credit note".
    if (deliveryReturnId) {
      statements.push(
        c.var.DB.prepare(
          "UPDATE delivery_returns SET credit_note_id = ? WHERE id = ? AND COALESCE(credit_note_id, '') = ''",
        ).bind(id, deliveryReturnId),
      );
    }

    if (isIssuedStatus(requestedStatus) && totalAmount > 0) {
      // Mirror the PUT-POSTED path: decrement customer A/R and, if a specific
      // invoice is pinned, re-evaluate invoice totals + status.
      statements.push(
        c.var.DB.prepare(
          `UPDATE customers SET outstandingSen = GREATEST(0, outstandingSen - ?) WHERE id = ?`,
        ).bind(totalAmount, invoice.customerId),
      );
      for (const p of parts) {
        statements.push(...(await buildInvoiceCascadeForCN(c.var.DB, p.invoiceId, p.amountSen, now)));
      }

      // Phase 1 (2026-06) — GL legs land in the SAME batch as the cascade:
      // DR 510/520 (+ DR 350 tax) / CR debtor control. A build failure
      // ABORTS the request — the subledger must never move without the GL.
      try {
        const orgId = getOrgId(c);
        const actorUserId =
          (
            c as unknown as { get: (k: string) => string | undefined }
          ).get("userId") ?? null;
        // First post = "credit_note"; a re-post after Back to Draft takes a
        // fresh restate source. null = a live set exists — never post twice.
        const sourceType = await noteLedgerSourceType(c.var.DB, orgId, "credit_note", id);
        if (sourceType) {
          const legs = await buildCreditNoteLedgerLegs(
            c.var.DB,
            orgId,
            {
              id,
              noteNumber,
              customerId: invoice.customerId,
              reason: String(reason),
            },
            totalAmount,
            actorUserId,
            sourceType,
          );
          const { statements: ledgerStmts } =
            await buildJournalEntryStatements(c.var.DB, orgId, legs, { docDate: date });
          statements.push(...ledgerStmts);
        }
      } catch (e) {
        if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
        console.error(`[ledger] CN ${id} GL build failed — aborting:`, e);
        return c.json(
          {
            success: false,
            error:
              "Failed to build the GL posting for this credit note — nothing was saved. Retry, and report if it persists.",
          },
          500,
        );
      }
    }

    const save = (no: string) => c.var.DB.batch([insertNote(no), ...statements]);
    // A note born issued has its number in the ledger lines above, so only a
    // draft can move on to the next number.
    if (isIssuedStatus(requestedStatus)) await save(noteNumber);
    else await saveWithNumber(noteNumber, readNextNoteNumber, save, async () =>
      !!deliveryReturnId && !!(await noteOfReturn(freshReads(c.var.DB))));

    const created = await c.var.DB.prepare(
      "SELECT * FROM credit_notes WHERE id = ?",
    )
      .bind(id)
      .first<CreditNoteRow>();
    if (!created) {
      return c.json(
        { success: false, error: "Failed to create credit note" },
        500,
      );
    }
    // Audit emit (P3.4) — CN create. Sensitive because issuing a CN
    // decrements customer A/R and can flip an invoice's totals.
    await emitAudit(c, {
      resource: "credit-notes",
      resourceId: id,
      action: "create",
      after: rowToCreditNote(created),
    });
    return c.json({ success: true, data: rowToCreditNote(created, parts) }, 201);
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// GET /api/credit-notes/:id — single
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "credit-notes", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const row = await c.var.DB.prepare(
    "SELECT * FROM credit_notes WHERE id = ?",
  )
    .bind(id)
    .first<CreditNoteRow>();
  if (!row || (await noteIsDeleted(c.var.DB, getOrgId(c), "credit_note", id))) {
    return c.json({ success: false, error: "Credit note not found" }, 404);
  }
  return c.json({ success: true, data: rowToCreditNote(row, await loadCnParts(c.var.DB, row)) });
});

// PUT /api/credit-notes/:id — update status / approvedBy.
//
// The invoice/customer cascade fires on the first transition out of DRAFT
// (DRAFT → APPROVED or DRAFT → POSTED). Once the CN is "issued" (APPROVED
// or POSTED) the invoice totals + customer A/R have already absorbed the
// amount, so a later APPROVED → POSTED (or the reverse) must NOT fire the
// cascade again. Idempotent: repeated PUTs with the same status are a
// no-op beyond the status/approvedBy column update.
app.put("/:id", async (c) => {
  // RBAC gate (P3.3-followup) — credit-notes:update.
  const denied = await requirePermission(c, "credit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM credit_notes WHERE id = ?",
    )
      .bind(id)
      .first<CreditNoteRow>();
    // A deleted draft is gone from every list — it cannot be posted either.
    if (!existing || (await noteIsDeleted(c.var.DB, getOrgId(c), "credit_note", id))) {
      return c.json({ success: false, error: "Credit note not found" }, 404);
    }
    const body = await c.req.json();
    let status = existing.status;
    let approvedBy = existing.approvedBy;
    if (body.status) {
      if (!["DRAFT", "APPROVED", "POSTED"].includes(body.status)) {
        return c.json({ success: false, error: "Status must be DRAFT, APPROVED or POSTED." }, 400);
      }
      status = body.status;
      if (body.status === "APPROVED" || body.status === "POSTED") {
        approvedBy = await actorName(c);
      }
    }

    // A plain status edit never takes an issued credit note back out. Its
    // customer-credit (A/R reduction) + invoice-total cascade fire on the
    // DRAFT→issued transition and are NOT idempotent, so issued→DRAFT→issued
    // here would apply the credit TWICE and drift customer A/R + invoice total
    // off the GL. Taking it back is POST /:id/unpost (Back to Draft), which
    // reverses the cascade and the GL in one batch. issued→issued
    // (APPROVED→POSTED) and DRAFT→issued stay allowed.
    if (
      isIssuedStatus(existing.status) &&
      status !== existing.status &&
      !isIssuedStatus(status)
    ) {
      return c.json(
        {
          success: false,
          error: `Credit note ${existing.noteNumber} is already issued. Use Back to Draft to take it back — that also returns the amount to the customer and the invoice.`,
        },
        409,
      );
    }

    // Fire cascade only on the first DRAFT → issued transition. Once the
    // existing row is already APPROVED or POSTED, the invoice cascade has
    // already been applied (either here on the earlier transition, or via
    // POST if the CN was created directly in an issued state).
    const transitionedToIssued =
      !isIssuedStatus(existing.status) && isIssuedStatus(status);

    const statements: D1PreparedStatement[] = [
      noteStatusGuard(c.var.DB, "credit_note", id, existing.status),
      c.var.DB.prepare(
        "UPDATE credit_notes SET status = ?, approvedBy = ? WHERE id = ?",
      ).bind(status, approvedBy, id),
    ];

    if (transitionedToIssued && existing.totalAmount > 0) {
      // Phase 1 (2026-06) — cap at issue time: the CN must not exceed the
      // invoice's uncollected balance (totalSen − paidAmount). Without this
      // an oversized CN floors the invoice at 0 but still strips the FULL
      // amount off customer A/R → negative outstanding + control-account
      // drift.
      const parts = await loadCnParts(c.var.DB, existing);
      if (parts.length) {
        const invs = await loadAllocInvoices(c.var.DB, parts.map((p) => p.invoiceId));
        // A vanished invoice is skipped, as before (the cascade finds nothing).
        const present = parts.filter((p) => invs.has(p.invoiceId));
        const plan = planCnAllocations(
          present.map((p) => ({ invoiceId: p.invoiceId, amountSen: p.amountSen })),
          [...invs.values()],
          present.reduce((n, p) => n + p.amountSen, 0),
          { checkIssued: true },
        );
        if (present.length && "error" in plan) {
          const status = /draft|cancelled/.test(plan.error) ? 409 : 400;
          return c.json({ success: false, error: plan.error }, status);
        }
      }

      // Customer A/R: a credit note reduces what the customer owes.
      statements.push(
        c.var.DB.prepare(
          `UPDATE customers SET outstandingSen = GREATEST(0, outstandingSen - ?) WHERE id = ?`,
        ).bind(existing.totalAmount, existing.customerId),
      );
      // If pinned to a specific invoice, reduce that invoice's totalSen and
      // re-evaluate its status (PAID / PARTIAL_PAID) so aging math stays
      // correct. `buildInvoiceCascadeForCN` floors the invoice totals at 0
      // and preserves paidAmount (never over-credits).
      {
        const now = new Date().toISOString();
        for (const p of parts) {
          statements.push(...(await buildInvoiceCascadeForCN(c.var.DB, p.invoiceId, p.amountSen, now)));
        }
      }

      // Phase 1 (2026-06) — GL legs in the SAME batch as the cascade.
      // Build failure ABORTS the request (no silent skip).
      try {
        const orgId = getOrgId(c);
        const actorUserId =
          (
            c as unknown as { get: (k: string) => string | undefined }
          ).get("userId") ?? null;
        // First post = "credit_note"; a re-post after Back to Draft takes a
        // fresh restate source. null = a live set exists — never post twice.
        const sourceType = await noteLedgerSourceType(c.var.DB, orgId, "credit_note", id);
        if (sourceType) {
          const legs = await buildCreditNoteLedgerLegs(
            c.var.DB,
            orgId,
            {
              id,
              noteNumber: existing.noteNumber,
              customerId: existing.customerId,
              reason: existing.reason,
            },
            existing.totalAmount,
            actorUserId,
            sourceType,
          );
          const { statements: ledgerStmts } =
            await buildJournalEntryStatements(c.var.DB, orgId, legs, { docDate: existing.date ?? null });
          statements.push(...ledgerStmts);
        }
      } catch (e) {
        if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
        console.error(`[ledger] CN ${id} GL build failed — aborting:`, e);
        return c.json(
          {
            success: false,
            error:
              "Failed to build the GL posting for this credit note — nothing was saved. Retry, and report if it persists.",
          },
          500,
        );
      }
    }

    try {
      await c.var.DB.batch(statements);
    } catch (e) {
      if (isNoteStatusMoved(e)) {
        return c.json(
          { success: false, error: `Credit note ${existing.noteNumber} was just changed by someone else. Reload it and try again.` },
          409,
        );
      }
      throw e;
    }

    const updated = await c.var.DB.prepare(
      "SELECT * FROM credit_notes WHERE id = ?",
    )
      .bind(id)
      .first<CreditNoteRow>();
    if (!updated) {
      return c.json({ success: false, error: "Credit note not found" }, 404);
    }
    // Create was audited; the update was not — yet this handler owns the
    // DRAFT → APPROVED/POSTED transition that fires the non-idempotent
    // customer-credit (A/R reduction) and invoice-total cascade and posts the
    // GL legs. Snapshot both sides so the approval is attributable.
    await emitAudit(c, {
      resource: "credit-notes",
      resourceId: id,
      action: "update",
      before: rowToCreditNote(existing),
      after: rowToCreditNote(updated),
    });
    return c.json({ success: true, data: rowToCreditNote(updated, await loadCnParts(c.var.DB, updated)) });
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// POST /api/credit-notes/:id/unpost — Back to Draft (owner 2026-10-17,
// Finance v2). Undoes an issue in ONE batch: the note returns to DRAFT, the
// customer owes the amount again, the invoice gets it back on its total, and
// the GL legs are mirrored and hidden (buildNoteUnpostStatements), so the
// books read as if the note had never been issued while the trail stays. The
// note can then be posted again (the re-post takes a fresh ledger source).
app.post("/:id/unpost", async (c) => {
  const denied = await requirePermission(c, "credit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const existing = await c.var.DB.prepare(
    "SELECT * FROM credit_notes WHERE id = ?",
  )
    .bind(id)
    .first<CreditNoteRow>();
  if (!existing) {
    return c.json({ success: false, error: "Credit note not found" }, 404);
  }
  if (!isIssuedStatus(existing.status)) {
    return c.json(
      { success: false, error: `Credit note ${existing.noteNumber} is already a draft.` },
      409,
    );
  }
  const amount = Number(existing.totalAmount) || 0;
  const statements: D1PreparedStatement[] = [
    noteStatusGuard(c.var.DB, "credit_note", id, existing.status),
    c.var.DB.prepare(
      "UPDATE credit_notes SET status = 'DRAFT', approvedBy = NULL WHERE id = ?",
    ).bind(id),
  ];
  if (amount > 0) {
    statements.push(
      c.var.DB.prepare(
        "UPDATE customers SET outstandingSen = outstandingSen + ? WHERE id = ?",
      ).bind(amount, existing.customerId),
    );
    // Every invoice the note credited gets its part back (owner 2026-12-07).
    const nowIso = new Date().toISOString();
    for (const p of await loadCnParts(c.var.DB, existing)) {
      const inv = await c.var.DB.prepare(
        "SELECT invoiceNo, totalSen, subtotalSen, paidAmount, status FROM invoices WHERE id = ?",
      )
        .bind(p.invoiceId)
        .first<{ invoiceNo: string; totalSen: number; subtotalSen: number; paidAmount: number; status: string }>();
      if (inv?.status === "CANCELLED") {
        return c.json(
          { success: false, error: `Invoice ${inv.invoiceNo} is cancelled — its credit note can't go back to draft.` },
          409,
        );
      }
      if (inv) {
        const next = invoiceAfterNoteReversal(inv, "credit_note", p.amountSen);
        statements.push(
          c.var.DB.prepare(
            `UPDATE invoices
                SET totalSen = ?, subtotalSen = ?, status = ?, updated_at = ?
              WHERE id = ?`,
          ).bind(next.totalSen, next.subtotalSen, next.status, nowIso, p.invoiceId),
        );
      }
    }
  }
  try {
    const actorUserId =
      (
        c as unknown as { get: (k: string) => string | undefined }
      ).get("userId") ?? null;
    statements.push(
      ...(await buildNoteUnpostStatements(
        c.var.DB,
        orgId,
        "credit_note",
        { id, noteNumber: existing.noteNumber, date: existing.date ?? null },
        actorUserId,
      )),
    );
  } catch (e) {
    if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
    console.error(`[ledger] CN ${id} back-to-draft GL build failed — aborting:`, e);
    return c.json(
      {
        success: false,
        error:
          "Failed to build the GL reversal for this credit note — nothing was changed. Retry, and report if it persists.",
      },
      500,
    );
  }

  try {
    await c.var.DB.batch(statements);
  } catch (e) {
    if (isNoteStatusMoved(e)) {
      return c.json(
        { success: false, error: `Credit note ${existing.noteNumber} was just changed by someone else. Reload it and try again.` },
        409,
      );
    }
    throw e;
  }

  const updated = await c.var.DB.prepare(
    "SELECT * FROM credit_notes WHERE id = ?",
  )
    .bind(id)
    .first<CreditNoteRow>();
  if (!updated) {
    return c.json({ success: false, error: "Credit note not found" }, 404);
  }
  await emitAudit(c, {
    resource: "credit-notes",
    resourceId: id,
    action: "unpost",
    before: rowToCreditNote(existing),
    after: rowToCreditNote(updated),
  });
  return c.json({ success: true, data: rowToCreditNote(updated) });
});

// PUT /api/credit-notes/:id/edit — change a draft (owner 2026-10-20 「edit,
// duplicate, delete 可以做， approve 不需要」): its invoice, reason, detail and
// lines, checked as on create (the customer block re-read from the invoice,
// the total within what the invoice still has uncollected). A draft has
// touched nothing, so nothing else moves; a posted note goes Back to Draft
// first. Its number and delivery return stay; its date changes only when one is sent (owner 2026-11-17).
app.put("/:id/edit", async (c) => {
  const denied = await requirePermission(c, "credit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const existing = await db
    .prepare("SELECT * FROM credit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<CreditNoteRow>();
  if (!existing || (await noteIsDeleted(db, orgId, "credit_note", id))) {
    return c.json({ success: false, error: "Credit note not found" }, 404);
  }
  const notDraft = noteDraftOnly("Credit note", existing.noteNumber, existing.status, "edited");
  if (notDraft) return c.json({ success: false, error: notDraft }, 409);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ success: false, error: "Invalid request body" }, 400);
  const allocReq = parseCnAllocations(body.allocations);
  if (allocReq && "error" in allocReq) return c.json({ success: false, error: allocReq.error }, 400);
  const invoiceId = allocReq?.length
    ? allocReq[0].invoiceId
    : typeof body.invoiceId === "string" ? body.invoiceId.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason : "";
  if (!invoiceId || !reason) {
    return c.json({ success: false, error: "invoiceId, reason, and items are required" }, 400);
  }
  if (!(CREDIT_NOTE_REASONS as readonly string[]).includes(reason)) {
    return c.json({ success: false, error: `Unknown reason "${reason}".` }, 400);
  }
  const parsed = parseNoteItems(body.items, "Credit note");
  if ("error" in parsed) return c.json({ success: false, error: parsed.error }, 400);
  // Scoped to the organisation (FROM invoices WHERE id IN (…) AND orgId = ?).
  const allocInvoices = await loadAllocInvoices(db, allocReq?.length ? allocReq.map((a) => a.invoiceId) : [invoiceId], orgId);
  const invoice = allocInvoices.get(invoiceId) as
    | (CnAllocInvoice & {
        invoiceDate?: string | null; invoice_date?: string | null; customerName: string;
        customerState: string | null; customerAddress: string | null; attention: string | null; customerPhone: string | null;
      })
    | undefined;
  if (!invoice) return c.json({ success: false, error: "Invoice not found" }, 404);
  // The date: sent = checked as on create (on or after every invoice); not
  // sent = the draft keeps its own.
  const latestInvDate = [...allocInvoices.values()]
    .map((v) => String(v.invoiceDate ?? v.invoice_date ?? "").slice(0, 10))
    .sort()
    .pop() ?? (invoice.invoiceDate ?? invoice.invoice_date);
  const dated = resolveNoteDate(
    body.date === undefined ? existing.date : body.date,
    latestInvDate,
    todayYmdMY(),
    "Credit note",
  );
  if ("error" in dated) return c.json({ success: false, error: dated.error }, 400);
  const plan = planCnAllocations(
    allocReq?.length ? allocReq : [{ invoiceId, amountSen: parsed.totalSen }],
    [...allocInvoices.values()],
    parsed.totalSen,
    { checkIssued: false },
  );
  if ("error" in plan) return c.json({ success: false, error: plan.error }, 400);
  await ensureCnAllocations(db);
  await db.batch(cnAllocationStatements(db, id, plan.parts, orgId, new Date().toISOString()));
  await db
    .prepare(
      `UPDATE credit_notes
          SET invoiceId = ?, invoiceNumber = ?, customerId = ?, customerName = ?, customerState = ?,
              customerAddress = ?, attention = ?, customerPhone = ?,
              reason = ?, reasonDetail = ?, totalAmount = ?, items = ?, date = ?
        WHERE id = ? AND orgId = ? AND status = 'DRAFT'`,
    )
    .bind(
      invoice.id, cnInvoiceLabel(plan.parts), invoice.customerId, invoice.customerName, invoice.customerState,
      invoice.customerAddress, invoice.attention, invoice.customerPhone,
      reason, typeof body.reasonDetail === "string" ? body.reasonDetail : "", parsed.totalSen, JSON.stringify(parsed.items), dated.date,
      id, orgId,
    )
    .run();
  const updated = await db
    .prepare("SELECT * FROM credit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<CreditNoteRow>();
  if (!updated) return c.json({ success: false, error: "Credit note not found" }, 404);
  await emitAudit(c, {
    resource: "credit-notes",
    resourceId: id,
    action: "update",
    before: rowToCreditNote(existing),
    after: rowToCreditNote(updated, plan.parts),
  });
  return c.json({ success: true, data: rowToCreditNote(updated, plan.parts) });
});

// DELETE /api/credit-notes/:id — delete a draft (owner 2026-10-20). It is
// hidden from every list and the row kept (document_lifecycle DELETED); a
// delivery return it was raised from lets go of it, so the return can take a
// new note. Its number is not used again. A posted note goes Back to Draft
// first.
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "credit-notes", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const existing = await db
    .prepare("SELECT * FROM credit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<CreditNoteRow>();
  if (!existing || (await noteIsDeleted(db, orgId, "credit_note", id))) {
    return c.json({ success: false, error: "Credit note not found" }, 404);
  }
  const notDraft = noteDraftOnly("Credit note", existing.noteNumber, existing.status, "deleted");
  if (notDraft) return c.json({ success: false, error: notDraft }, 409);
  await ensureDeliveryReturnTables(db);
  const actorUserId = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  await db.batch([
    noteDeleteStatement(db, orgId, "credit_note", id, actorUserId),
    db.prepare("UPDATE delivery_returns SET credit_note_id = NULL WHERE credit_note_id = ?").bind(id),
  ]);
  await emitAudit(c, {
    resource: "credit-notes",
    resourceId: id,
    action: "delete",
    before: rowToCreditNote(existing),
  });
  return c.json({ success: true });
});

export default app;
