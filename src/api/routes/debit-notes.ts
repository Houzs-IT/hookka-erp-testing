// ---------------------------------------------------------------------------
// D1-backed debit-notes route.
//
// Mirrors the old src/api/routes/debit-notes.ts shape so the SPA frontend
// doesn't need any changes. The `items` column is stored as JSON TEXT in D1
// and is parsed back to an array of line items on read / stringified on write.
//
// GET / returns { success, data, total } — note the extra `total` field that
// the frontend expects.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { idempotent } from "../lib/idempotency";
import { saveWithNumber } from "../lib/monthly-number";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import { buildJournalEntryStatements } from "../lib/journal-hash";
import { ClosedYearError } from "../lib/fiscal";
import { nextSelfNumber } from "../lib/doc-number-service";
import {
  buildDebitNoteLedgerLegs,
  buildNoteUnpostStatements,
  invoiceAfterNoteReversal,
  isNoteStatusMoved,
  noteLedgerSourceType,
  noteStatusGuard,
} from "../lib/note-ledger";
import { actorName } from "../lib/actor-name";
import {
  DEBIT_NOTE_REASONS,
  noteDeleteStatement,
  noteDraftOnly,
  noteIsDeleted,
  notDeletedSql,
  parseNoteItems,
} from "../lib/note-edit";
import { todayYmdMY } from "../../lib/utils";

const app = new Hono<Env>();

type DebitNoteRow = {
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

// Tier D D2 fix 2026-05-21 — mirror of PR 0 #6 for Credit Notes. The
// original `unitPrice` / `total` field names were unit-ambiguous; a
// caller posting `unitPrice: 4800.00` (RM 4800) would land 4800 in
// `outstandingSen` (= RM 48, 100× off). Renamed to `unitPriceSen` /
// `totalSen` at the JSON shape boundary, with read-side back-compat
// for legacy rows.
type DNItem = {
  description: string;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
};

type LegacyDNItem = {
  description: string;
  quantity: number;
  unitPrice?: number;
  total?: number;
  unitPriceSen?: number;
  totalSen?: number;
};

function parseItems(raw: string | null): DNItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LegacyDNItem[];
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

function rowToDebitNote(row: DebitNoteRow) {
  return {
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
  return `dn-${crypto.randomUUID().slice(0, 8)}`;
}

async function nextDNNo(db: D1Database): Promise<string> {
  // DN-YYMM-NNN sequential. Bug fix 2026-04-28: previous Math.random
  // sequence was collision-prone and not monotonic. Same pattern as
  // SO/PO/DO/GRN/PI/CN. The prefix is Settings' (Document Numbering,
  // 2026-10-20) — nextSelfNumber.
  return nextSelfNumber(db, "DN");
}

// GET /api/debit-notes — list all
app.get("/", async (c) => {
  // RBAC gate (P3.3-followup) — debit-notes:read.
  const denied = await requirePermission(c, "debit-notes", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  // A deleted note is hidden from the list (DELETE /:id keeps the row).
  const res = await c.var.DB.prepare(
    `SELECT * FROM debit_notes WHERE orgId = ? AND ${notDeletedSql("debit_note", "debit_notes")} ORDER BY date DESC`,
  )
    .bind(orgId)
    .all<DebitNoteRow>();
  const data = (res.results ?? []).map(rowToDebitNote);
  return c.json({ success: true, data, total: data.length });
});

// POST /api/debit-notes — create
app.post("/", idempotent(), async (c) => {
  // RBAC gate (P3.3-followup) — debit-notes:create.
  const denied = await requirePermission(c, "debit-notes", "create");
  if (denied) return denied;
  try {
    const body = await c.req.json();
    const { invoiceId, reason, reasonDetail, items } = body;
    if (!invoiceId || !reason || !items || items.length === 0) {
      return c.json(
        {
          success: false,
          error: "invoiceId, reason, and items are required",
        },
        400,
      );
    }
    // PR 5 (2026-05-20) — pull the customer-block fields so DN can
    // snapshot them. Mirror of the credit-notes.ts treatment.
    const invoice = await c.var.DB.prepare(
      `SELECT id, invoiceNo, customerId, customerName, customerState,
              customerAddress, attention, customerPhone
         FROM invoices WHERE id = ?`,
    )
      .bind(invoiceId)
      .first<{
        id: string;
        invoiceNo: string;
        customerId: string;
        customerName: string;
        customerState: string | null;
        customerAddress: string | null;
        attention: string | null;
        customerPhone: string | null;
      }>();
    if (!invoice) {
      return c.json({ success: false, error: "Invoice not found" }, 404);
    }

    // Tier D D2 — strict validation: reject unitPrice (legacy ambiguous),
    // require unitPriceSen integer.
    const rawItems = items as Array<{
      description?: string;
      quantity?: number;
      unitPriceSen?: number;
      unitPrice?: number;
    }>;
    const parsedItems: DNItem[] = [];
    for (const item of rawItems) {
      if (item.unitPriceSen === undefined && item.unitPrice !== undefined) {
        return c.json(
          {
            success: false,
            error: `Debit note item must send 'unitPriceSen' (integer sen), not 'unitPrice'. Use Math.round(rm * 100) on the client.`,
          },
          400,
        );
      }
      const unitPriceSen = Number(item.unitPriceSen);
      if (!Number.isInteger(unitPriceSen) || unitPriceSen < 0) {
        return c.json(
          {
            success: false,
            error: `Debit note unitPriceSen must be a non-negative integer (got ${item.unitPriceSen}).`,
          },
          400,
        );
      }
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return c.json(
          {
            success: false,
            error: `Debit note quantity must be > 0 (got ${item.quantity}).`,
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
    const readNext = () => nextDNNo(c.var.DB);
    const date = todayYmdMY();

    await saveWithNumber(await readNext(), readNext, (no) => c.var.DB.prepare(
      // PR 5 — INSERT carries customerState / customerAddress /
      // attention / customerPhone snapshotted from the invoice.
      `INSERT INTO debit_notes (id, noteNumber, invoiceId, invoiceNumber, customerId,
         customerName, customerState, customerAddress, attention, customerPhone,
         date, reason, reasonDetail, totalAmount, status, approvedBy, items)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        no,
        invoice.id,
        invoice.invoiceNo,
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
        "DRAFT",
        null,
        JSON.stringify(parsedItems),
      )
      .run());

    const created = await c.var.DB.prepare(
      "SELECT * FROM debit_notes WHERE id = ?",
    )
      .bind(id)
      .first<DebitNoteRow>();
    if (!created) {
      return c.json(
        { success: false, error: "Failed to create debit note" },
        500,
      );
    }
    // Audit emit (P3.4) — DN create. Sensitive because issuing a DN
    // increments customer A/R and can bump an invoice's totalSen.
    await emitAudit(c, {
      resource: "debit-notes",
      resourceId: id,
      action: "create",
      after: rowToDebitNote(created),
    });
    return c.json({ success: true, data: rowToDebitNote(created) }, 201);
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// GET /api/debit-notes/:id — single
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "debit-notes", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const row = await c.var.DB.prepare(
    "SELECT * FROM debit_notes WHERE id = ?",
  )
    .bind(id)
    .first<DebitNoteRow>();
  if (!row || (await noteIsDeleted(c.var.DB, getOrgId(c), "debit_note", id))) {
    return c.json({ success: false, error: "Debit note not found" }, 404);
  }
  return c.json({ success: true, data: rowToDebitNote(row) });
});

// PUT /api/debit-notes/:id — update status / approvedBy.
// Mirror of the credit-note flow, but inverted: when the DN goes POSTED
// (E5) we INCREMENT customer A/R, and if pinned to an invoice we bump
// that invoice's totalSen. Idempotent: only fires on the actual transition
// into POSTED (not on repeated PUTs with the same status).
app.put("/:id", async (c) => {
  // RBAC gate (P3.3-followup) — debit-notes:update.
  const denied = await requirePermission(c, "debit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM debit_notes WHERE id = ?",
    )
      .bind(id)
      .first<DebitNoteRow>();
    // A deleted draft is gone from every list — it cannot be posted either.
    if (!existing || (await noteIsDeleted(c.var.DB, getOrgId(c), "debit_note", id))) {
      return c.json({ success: false, error: "Debit note not found" }, 404);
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

    // A plain status edit never takes a posted debit note back out
    // (BUG-2026-10-17-316): its charge (customer A/R + invoice total) fires on
    // the transition INTO POSTED and is not idempotent, so POSTED → APPROVED /
    // DRAFT → POSTED here charged the customer twice. Taking it back is
    // POST /:id/unpost (Back to Draft), which reverses the charge and the GL.
    if (existing.status === "POSTED" && status !== "POSTED") {
      return c.json(
        {
          success: false,
          error: `Debit note ${existing.noteNumber} is already posted. Use Back to Draft to take it back — that also takes the amount off the customer and the invoice.`,
        },
        409,
      );
    }

    const transitionedToPosted =
      existing.status !== "POSTED" && status === "POSTED";

    const statements: D1PreparedStatement[] = [
      noteStatusGuard(c.var.DB, "debit_note", id, existing.status),
      c.var.DB.prepare(
        "UPDATE debit_notes SET status = ?, approvedBy = ? WHERE id = ?",
      ).bind(status, approvedBy, id),
    ];

    if (transitionedToPosted && existing.totalAmount > 0) {
      // Customer A/R: a debit note adds to what the customer owes.
      statements.push(
        c.var.DB.prepare(
          `UPDATE customers SET outstandingSen = outstandingSen + ? WHERE id = ?`,
        ).bind(existing.totalAmount, existing.customerId),
      );
      // If pinned to a specific invoice, bump that invoice's totalSen AND
      // re-evaluate its status. Phase 1 fix (2026-06): the original code
      // bumped totals without touching status, so a PAID invoice gained a
      // DN, owed money again, yet still displayed PAID and dropped out of
      // aging. Mirror of buildInvoiceCascadeForCN with the sign flipped:
      //   paidAmount >= newTotal && paidAmount > 0 → PAID
      //   paidAmount > 0                            → PARTIAL_PAID
      //   else                                      → SENT (re-opened)
      if (existing.invoiceId) {
        const inv = await c.var.DB.prepare(
          "SELECT invoiceNo, totalSen, subtotalSen, paidAmount, status FROM invoices WHERE id = ?",
        )
          .bind(existing.invoiceId)
          .first<{
            invoiceNo: string;
            totalSen: number;
            subtotalSen: number;
            paidAmount: number;
            status: string;
          }>();
        // A note only moves an issued invoice: on a DRAFT the charge would
        // land twice (now, and when the draft posts at its raised total); a
        // CANCELLED one is gone. (owner 2026-10-17)
        if (inv && (inv.status === "DRAFT" || inv.status === "CANCELLED")) {
          return c.json(
            {
              success: false,
              error: inv.status === "DRAFT"
                ? `Invoice ${inv.invoiceNo} is still a draft — post the invoice first.`
                : `Invoice ${inv.invoiceNo} is cancelled.`,
            },
            409,
          );
        }
        if (inv) {
          const now = new Date().toISOString();
          const newTotal = (Number(inv.totalSen) || 0) + existing.totalAmount;
          const newSubtotal =
            (Number(inv.subtotalSen) || 0) + existing.totalAmount;
          const paid = Number(inv.paidAmount) || 0;
          const nextStatus =
            paid >= newTotal && paid > 0
              ? "PAID"
              : paid > 0
                ? "PARTIAL_PAID"
                : inv.status === "PAID"
                  ? "SENT"
                  : inv.status;
          statements.push(
            c.var.DB.prepare(
              `UPDATE invoices
                 SET totalSen = ?, subtotalSen = ?, status = ?, updated_at = ?
               WHERE id = ?`,
            ).bind(newTotal, newSubtotal, nextStatus, now, existing.invoiceId),
          );
        }
      }

      // Phase 1 (2026-06) — GL legs in the SAME batch as the cascade:
      // DR debtor control / CR 500 sales (+ CR 350 output tax). Build
      // failure ABORTS the request — the subledger must never move
      // without the GL.
      try {
        const orgId = getOrgId(c);
        const actorUserId =
          (
            c as unknown as { get: (k: string) => string | undefined }
          ).get("userId") ?? null;
        // First post = "debit_note"; a re-post after Back to Draft takes a
        // fresh restate source. null = a live set exists — never post twice.
        const sourceType = await noteLedgerSourceType(c.var.DB, orgId, "debit_note", id);
        if (sourceType) {
          const legs = await buildDebitNoteLedgerLegs(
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
        console.error(`[ledger] DN ${id} GL build failed — aborting:`, e);
        return c.json(
          {
            success: false,
            error:
              "Failed to build the GL posting for this debit note — nothing was saved. Retry, and report if it persists.",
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
          { success: false, error: `Debit note ${existing.noteNumber} was just changed by someone else. Reload it and try again.` },
          409,
        );
      }
      throw e;
    }

    const updated = await c.var.DB.prepare(
      "SELECT * FROM debit_notes WHERE id = ?",
    )
      .bind(id)
      .first<DebitNoteRow>();
    if (!updated) {
      return c.json({ success: false, error: "Debit note not found" }, 404);
    }
    // Mirror of the credit-note gap: create was audited, the status transition
    // that actually charges the customer and posts the GL legs was not.
    await emitAudit(c, {
      resource: "debit-notes",
      resourceId: id,
      action: "update",
      before: rowToDebitNote(existing),
      after: rowToDebitNote(updated),
    });
    return c.json({ success: true, data: rowToDebitNote(updated) });
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// POST /api/debit-notes/:id/unpost — Back to Draft (owner 2026-10-17,
// Finance v2), the mirror of the credit-note one. A POSTED note: the customer
// no longer owes it, the invoice drops it from its total and the GL legs are
// mirrored and hidden, in ONE batch. Refused when the customer has already
// paid it (the invoice total would fall below what was received). An
// APPROVED note was never charged, so it just returns to DRAFT.
app.post("/:id/unpost", async (c) => {
  const denied = await requirePermission(c, "debit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const existing = await c.var.DB.prepare(
    "SELECT * FROM debit_notes WHERE id = ?",
  )
    .bind(id)
    .first<DebitNoteRow>();
  if (!existing) {
    return c.json({ success: false, error: "Debit note not found" }, 404);
  }
  if (existing.status !== "POSTED" && existing.status !== "APPROVED") {
    return c.json(
      { success: false, error: `Debit note ${existing.noteNumber} is already a draft.` },
      409,
    );
  }
  const amount = Number(existing.totalAmount) || 0;
  const statements: D1PreparedStatement[] = [
    noteStatusGuard(c.var.DB, "debit_note", id, existing.status),
    c.var.DB.prepare(
      "UPDATE debit_notes SET status = 'DRAFT', approvedBy = NULL WHERE id = ?",
    ).bind(id),
  ];
  if (existing.status === "POSTED" && amount > 0) {
    statements.push(
      c.var.DB.prepare(
        "UPDATE customers SET outstandingSen = GREATEST(0, outstandingSen - ?) WHERE id = ?",
      ).bind(amount, existing.customerId),
    );
    if (existing.invoiceId) {
      const inv = await c.var.DB.prepare(
        "SELECT invoiceNo, totalSen, subtotalSen, paidAmount, status FROM invoices WHERE id = ?",
      )
        .bind(existing.invoiceId)
        .first<{ invoiceNo: string; totalSen: number; subtotalSen: number; paidAmount: number; status: string }>();
      if (inv?.status === "CANCELLED") {
        return c.json(
          { success: false, error: `Invoice ${inv.invoiceNo} is cancelled — its debit note can't go back to draft.` },
          409,
        );
      }
      if (inv) {
        if ((Number(inv.paidAmount) || 0) > (Number(inv.totalSen) || 0) - amount) {
          return c.json(
            {
              success: false,
              error: `The customer has already paid part of debit note ${existing.noteNumber} on invoice ${inv.invoiceNo}. Undo or reduce that receipt first.`,
            },
            409,
          );
        }
        const next = invoiceAfterNoteReversal(inv, "debit_note", amount);
        statements.push(
          c.var.DB.prepare(
            `UPDATE invoices
                SET totalSen = ?, subtotalSen = ?, status = ?, updated_at = ?
              WHERE id = ?`,
          ).bind(next.totalSen, next.subtotalSen, next.status, new Date().toISOString(), existing.invoiceId),
        );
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
          "debit_note",
          { id, noteNumber: existing.noteNumber, date: existing.date ?? null },
          actorUserId,
        )),
      );
    } catch (e) {
      if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
      console.error(`[ledger] DN ${id} back-to-draft GL build failed — aborting:`, e);
      return c.json(
        {
          success: false,
          error:
            "Failed to build the GL reversal for this debit note — nothing was changed. Retry, and report if it persists.",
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
        { success: false, error: `Debit note ${existing.noteNumber} was just changed by someone else. Reload it and try again.` },
        409,
      );
    }
    throw e;
  }

  const updated = await c.var.DB.prepare(
    "SELECT * FROM debit_notes WHERE id = ?",
  )
    .bind(id)
    .first<DebitNoteRow>();
  if (!updated) {
    return c.json({ success: false, error: "Debit note not found" }, 404);
  }
  await emitAudit(c, {
    resource: "debit-notes",
    resourceId: id,
    action: "unpost",
    before: rowToDebitNote(existing),
    after: rowToDebitNote(updated),
  });
  return c.json({ success: true, data: rowToDebitNote(updated) });
});

// PUT /api/debit-notes/:id/edit — change a draft (owner 2026-10-20 「edit,
// duplicate, delete 可以做， approve 不需要」), the mirror of the credit-note
// one: its invoice, reason, detail and lines, checked as on create (the
// customer block re-read from the invoice). A draft has charged nothing, so
// nothing else moves; an approved or posted note goes Back to Draft first.
// Its number and date stay.
app.put("/:id/edit", async (c) => {
  const denied = await requirePermission(c, "debit-notes", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const existing = await db
    .prepare("SELECT * FROM debit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<DebitNoteRow>();
  if (!existing || (await noteIsDeleted(db, orgId, "debit_note", id))) {
    return c.json({ success: false, error: "Debit note not found" }, 404);
  }
  const notDraft = noteDraftOnly("Debit note", existing.noteNumber, existing.status, "edited");
  if (notDraft) return c.json({ success: false, error: notDraft }, 409);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ success: false, error: "Invalid request body" }, 400);
  const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason : "";
  if (!invoiceId || !reason) {
    return c.json({ success: false, error: "invoiceId, reason, and items are required" }, 400);
  }
  if (!(DEBIT_NOTE_REASONS as readonly string[]).includes(reason)) {
    return c.json({ success: false, error: `Unknown reason "${reason}".` }, 400);
  }
  const parsed = parseNoteItems(body.items, "Debit note");
  if ("error" in parsed) return c.json({ success: false, error: parsed.error }, 400);
  const invoice = await db
    .prepare(
      `SELECT id, invoiceNo, customerId, customerName, customerState,
              customerAddress, attention, customerPhone
         FROM invoices WHERE id = ? AND orgId = ?`,
    )
    .bind(invoiceId, orgId)
    .first<{
      id: string; invoiceNo: string; customerId: string; customerName: string;
      customerState: string | null; customerAddress: string | null; attention: string | null; customerPhone: string | null;
    }>();
  if (!invoice) return c.json({ success: false, error: "Invoice not found" }, 404);
  await db
    .prepare(
      `UPDATE debit_notes
          SET invoiceId = ?, invoiceNumber = ?, customerId = ?, customerName = ?, customerState = ?,
              customerAddress = ?, attention = ?, customerPhone = ?,
              reason = ?, reasonDetail = ?, totalAmount = ?, items = ?
        WHERE id = ? AND orgId = ? AND status = 'DRAFT'`,
    )
    .bind(
      invoice.id, invoice.invoiceNo, invoice.customerId, invoice.customerName, invoice.customerState,
      invoice.customerAddress, invoice.attention, invoice.customerPhone,
      reason, typeof body.reasonDetail === "string" ? body.reasonDetail : "", parsed.totalSen, JSON.stringify(parsed.items),
      id, orgId,
    )
    .run();
  const updated = await db
    .prepare("SELECT * FROM debit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<DebitNoteRow>();
  if (!updated) return c.json({ success: false, error: "Debit note not found" }, 404);
  await emitAudit(c, {
    resource: "debit-notes",
    resourceId: id,
    action: "update",
    before: rowToDebitNote(existing),
    after: rowToDebitNote(updated),
  });
  return c.json({ success: true, data: rowToDebitNote(updated) });
});

// DELETE /api/debit-notes/:id — delete a draft (owner 2026-10-20): hidden from
// every list, the row kept (document_lifecycle DELETED). Its number is not
// used again. An approved or posted note goes Back to Draft first.
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "debit-notes", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const existing = await db
    .prepare("SELECT * FROM debit_notes WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<DebitNoteRow>();
  if (!existing || (await noteIsDeleted(db, orgId, "debit_note", id))) {
    return c.json({ success: false, error: "Debit note not found" }, 404);
  }
  const notDraft = noteDraftOnly("Debit note", existing.noteNumber, existing.status, "deleted");
  if (notDraft) return c.json({ success: false, error: notDraft }, 409);
  const actorUserId = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  await noteDeleteStatement(db, orgId, "debit_note", id, actorUserId).run();
  await emitAudit(c, {
    resource: "debit-notes",
    resourceId: id,
    action: "delete",
    before: rowToDebitNote(existing),
  });
  return c.json({ success: true });
});

export default app;
