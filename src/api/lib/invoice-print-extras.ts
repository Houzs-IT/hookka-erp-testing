// ---------------------------------------------------------------------------
// invoice-print-extras.ts — the invoice PDF's per-line enrichment, extracted
// so BOTH the GET /api/invoices/:id/print-extras endpoint AND the backend
// customer-notice email path build the SAME rich invoice (owner 2026-07-13:
// "客户收到的发票要跟我打印的一样"). Before this, the emailed invoice was
// built from a thin invoice_items projection — no order refs, no spec lines,
// no category grouping, no due date — so it looked emptier than the real one.
//
// This is a 1:1 move of the endpoint logic. Read-only; joins sales_orders /
// production_orders / delivery_order_items to resolve, per invoice line:
// category, customer PO / SO / REF / our company SO, and the price build-up.
//
// 2026-07-17 (BUG-2026-07-17-001): the order refs are now resolved by the
// invoice line's OWN production_order_id — see refByPo below. The old
// code|fabric|size maps remain only as a legacy fallback.
// ---------------------------------------------------------------------------
// 2026-08-07: the price half now speaks the SHARED rule. `src/lib/invoice-line-price.ts`
// holds it in one place for the backend resolver, the invoice detail screen (read
// AND edit) and the PDF — see the rule block at the top of that file. Two things
// follow here: `unitSen` is the CHARGE (invoice_items.unitPriceSen), never the
// sales order's own unit, and every line carries the reconciliation verdict so no
// consumer has to re-derive it.
import { readInvoiceItemPoLink } from "./invoice-po-link";
import { CN_PER_INVOICE_SQL, ensureCnAllocations } from "./cn-allocations";
import { invoiceBuildUpReconciles, invoiceLineUnitSen } from "../../lib/invoice-line-price";
import {
  invoicePaymentLines,
  type DirectPaymentRow,
  type InvoicePrintPayment,
  type ReceiptAllocationRow,
} from "../../lib/invoice-payments-print";

interface DbLike {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      all<T = unknown>(): Promise<{ results?: T[] }>;
      first<T = unknown>(): Promise<T | null>;
    };
  };
}

export interface InvoiceLineExtra {
  itemCategory: string | null;
  gapInches: number | null;
  divanHeightInches: number | null;
  legHeightInches: number | null;
  totalHeightInches: number | null;
  specialOrder: string | null;
  baseSen: number;
  divanSen: number;
  legSen: number;
  specialSen: number;
  totalHeightSen: number;
  /**
   * The CHARGE for this invoice line — `invoice_items.unitPriceSen`, which is
   * authoritative (rule 1). It is NOT the sales order's own unit price and it is
   * NOT a re-sum of the components above; if the two disagree, the components
   * are the ones that are wrong.
   */
  unitSen: number;
  /**
   * Rule 3: whether base+divan+leg+totalHeight+special === unitSen. `false` means
   * the components above do not explain the charge and must not be displayed as a
   * build-up. Every renderer re-checks via `invoicePriceBuildUp`; this field is so
   * the verdict travels with the data instead of being re-derived by each caller.
   */
  buildUpReconciles: boolean;
  customerPOId?: string | null;
  customerSOLine?: string | null;
  customerRefLine?: string | null;
  companySO?: string | null;
}

export interface InvoicePrintExtras {
  customerSO: string;
  customerRef: string;
  priceByCode: Record<
    string,
    { baseSen: number; divanSen: number; legSen: number; specialSen: number; totalHeightSen: number; unitSen: number }
  >;
  items: Record<string, InvoiceLineExtra>;
  /** Σ issued credit notes − Σ posted debit notes on the invoice: the note
   *  cascade moved the stored totals by this much, so the printed invoice
   *  adds it back and shows what it was issued at (BUG-2026-10-17-315). */
  noteAdjustSen: number;
  /** Payments received against the invoice, to list on the print (review
   *  H1-6). Display only; sums to `paidSen`. */
  payments: InvoicePrintPayment[];
  /** The stored invoices.paidAmount (sen). */
  paidSen: number;
}

/**
 * Compute the invoice's print enrichment, or null when the invoice is not
 * found. Same output shape the /print-extras endpoint returns.
 *
 * orgId: the caller's company; another company's invoice reads as not found.
 * null only when the caller already holds the id from a row it gated itself.
 */
export async function computeInvoicePrintExtras(
  db: DbLike,
  invoiceId: string,
  orgId: string | null,
): Promise<InvoicePrintExtras | null> {
  const inv = await db
    .prepare(`SELECT id, salesOrderId, deliveryOrderId, customerId, paidAmount FROM invoices WHERE id = ?${orgId === null ? "" : " AND orgId = ?"}`)
    .bind(...(orgId === null ? [invoiceId] : [invoiceId, orgId]))
    .first<{
      id: string;
      salesOrderId: string | null;
      deliveryOrderId: string | null;
      customerId?: string | null;
      customer_id?: string | null;
      paidAmount?: number | null;
      paid_amount?: number | null;
    }>();
  if (!inv) return null;

  let customerSO = "";
  if (inv.salesOrderId) {
    const so = await db
      .prepare("SELECT customerSO, customerSOId FROM sales_orders WHERE id = ?")
      .bind(inv.salesOrderId)
      .first<{ customerSO: string | null; customerSOId: string | null }>();
    customerSO = so?.customerSOId || so?.customerSO || "";
  }
  let customerRef = "";
  if (inv.deliveryOrderId) {
    const refRow = await db
      .prepare(
        `SELECT po.customerReference AS r
           FROM delivery_order_items di
           JOIN production_orders po ON po.id = di.productionOrderId
          WHERE di.deliveryOrderId = ?
            AND po.customerReference IS NOT NULL
            AND po.customerReference != ''
          LIMIT 1`,
      )
      .bind(inv.deliveryOrderId)
      .first<{ r: string | null }>();
    customerRef = refRow?.r ?? "";
  }

  const soIdSeeds = new Set<string>();
  if (inv.salesOrderId) soIdSeeds.add(inv.salesOrderId);
  if (inv.deliveryOrderId) {
    const doLines = await db
      .prepare(
        `SELECT po.salesOrderId, po.companySOId, di.salesOrderNo
           FROM delivery_order_items di
           LEFT JOIN production_orders po ON po.id = di.productionOrderId
          WHERE di.deliveryOrderId = ?`,
      )
      .bind(inv.deliveryOrderId)
      .all<{ salesOrderId: string | null; companySOId: string | null; salesOrderNo: string | null }>();
    for (const d of doLines.results ?? []) {
      if (d.salesOrderId) soIdSeeds.add(d.salesOrderId);
      if (d.companySOId) soIdSeeds.add(d.companySOId);
      if (d.salesOrderNo) soIdSeeds.add(d.salesOrderNo);
    }
  }

  const realSoIds = new Set<string>();
  type SoRef = {
    companySO: string | null;
    customerPO: string | null;
    customerSO: string | null;
    customerSOId: string | null;
    reference: string | null;
  };
  const soRefByKey = new Map<string, SoRef>();
  if (soIdSeeds.size > 0) {
    const seeds = Array.from(soIdSeeds);
    const ph = seeds.map(() => "?").join(",");
    const soRes = await db
      .prepare(
        `SELECT id, companySO, companySOId, customerPO, customerSO, customerSOId, reference
           FROM sales_orders
          WHERE id IN (${ph}) OR companySOId IN (${ph}) OR companySO IN (${ph})`,
      )
      .bind(...seeds, ...seeds, ...seeds)
      .all<{
        id: string | null;
        companySO: string | null;
        companySOId: string | null;
        customerPO: string | null;
        customerSO: string | null;
        customerSOId: string | null;
        reference: string | null;
      }>();
    for (const s of soRes.results ?? []) {
      if (s.id) realSoIds.add(s.id);
      const v: SoRef = {
        companySO: s.companySOId ?? s.companySO ?? null,
        customerPO: s.customerPO ?? null,
        customerSO: s.customerSO ?? null,
        customerSOId: s.customerSOId ?? null,
        reference: s.reference ?? null,
      };
      for (const k of [s.id, s.companySOId, s.companySO]) if (k) soRefByKey.set(k, v);
    }
  }

  const tight = new Map<string, InvoiceLineExtra>();
  const loose = new Map<string, InvoiceLineExtra>();
  const byCode = new Map<string, InvoiceLineExtra>();
  // SO-SCOPED price/spec maps. The global product-code maps above are
  // first-one-wins across EVERY SO on the invoice, so a product+fabric+size
  // that repeats across different SOs (e.g. INV JAGER BEDFRAME on SV-2607-025
  // AND SO-2607-226) resolves to whichever SO's row was seen first — showing
  // the wrong base/special/T.Height and dropping the special-order text
  // (owner report). Keying by the line's OWN salesOrderId first fixes that;
  // the global maps stay as the legacy fallback for rows with no PO link.
  const tightBySo = new Map<string, InvoiceLineExtra>();
  const looseBySo = new Map<string, InvoiceLineExtra>();
  const byCodeBySo = new Map<string, InvoiceLineExtra>();
  const priceByCode: InvoicePrintExtras["priceByCode"] = {};
  if (realSoIds.size > 0) {
    const ids = Array.from(realSoIds);
    const ph = ids.map(() => "?").join(",");
    const siRes = await db
      .prepare(
        `SELECT salesOrderId, productCode, fabricCode, sizeLabel, itemCategory,
                gapInches, divanHeightInches, legHeightInches, specialOrder,
                basePriceSen, divanPriceSen, legPriceSen,
                specialOrderPriceSen, totalHeightPriceSen, unitPriceSen
           FROM sales_order_items WHERE salesOrderId IN (${ph})`,
      )
      .bind(...ids)
      .all<{
        salesOrderId: string | null;
        productCode: string | null;
        fabricCode: string | null;
        sizeLabel: string | null;
        itemCategory: string | null;
        gapInches: number | null;
        divanHeightInches: number | null;
        legHeightInches: number | null;
        specialOrder: string | null;
        basePriceSen: number;
        divanPriceSen: number;
        legPriceSen: number;
        specialOrderPriceSen: number;
        totalHeightPriceSen: number;
        unitPriceSen: number;
      }>();
    for (const r of siRes.results ?? []) {
      const soId = (r.salesOrderId ?? "").trim();
      const code = (r.productCode ?? "").trim();
      const fab = (r.fabricCode ?? "").trim();
      const size = (r.sizeLabel ?? "").trim();
      const g = r.gapInches ?? null;
      const d = r.divanHeightInches ?? null;
      const l = r.legHeightInches ?? null;
      const v: InvoiceLineExtra = {
        itemCategory: r.itemCategory ?? null,
        gapInches: g,
        divanHeightInches: d,
        legHeightInches: l,
        totalHeightInches:
          g == null && d == null && l == null
            ? null
            : (Number(g) || 0) + (Number(d) || 0) + (Number(l) || 0),
        specialOrder: r.specialOrder ?? null,
        baseSen: Number(r.basePriceSen) || 0,
        divanSen: Number(r.divanPriceSen) || 0,
        legSen: Number(r.legPriceSen) || 0,
        specialSen: Number(r.specialOrderPriceSen) || 0,
        totalHeightSen: Number(r.totalHeightPriceSen) || 0,
        // Candidate value only: this is the SALES ORDER row's unit. The final
        // per-invoice-line entry below replaces it with the invoice's own
        // charge, which is the authoritative one (rule 1).
        unitSen: Number(r.unitPriceSen) || 0,
        buildUpReconciles: false,
      };
      v.buildUpReconciles = invoiceBuildUpReconciles(v, v.unitSen);
      if (code) {
        const tk = `${code}|${fab}|${size}`;
        const lk = `${code}|${fab}`;
        if (!tight.has(tk)) tight.set(tk, v);
        if (!loose.has(lk)) loose.set(lk, v);
        if (!byCode.has(code)) byCode.set(code, v);
        // SO-scoped keys — first-one-wins WITHIN one SO (harmless: duplicate
        // lines in the same SO share the same price/spec).
        if (soId) {
          const stk = `${soId}|${code}|${fab}|${size}`;
          const slk = `${soId}|${code}|${fab}`;
          const sck = `${soId}|${code}`;
          if (!tightBySo.has(stk)) tightBySo.set(stk, v);
          if (!looseBySo.has(slk)) looseBySo.set(slk, v);
          if (!byCodeBySo.has(sck)) byCodeBySo.set(sck, v);
        }
        if (!priceByCode[code])
          priceByCode[code] = {
            baseSen: v.baseSen,
            divanSen: v.divanSen,
            legSen: v.legSen,
            specialSen: v.specialSen,
            totalHeightSen: v.totalHeightSen,
            unitSen: v.unitSen,
          };
      }
    }
  }

  type RefVal = {
    customerPOId: string | null;
    customerSOLine: string | null;
    customerRefLine: string | null;
    companySO: string | null;
  };
  const refTight = new Map<string, RefVal>();
  const refLoose = new Map<string, RefVal>();
  const refByCode = new Map<string, RefVal>();
  // BUG-2026-07-17-001 — the EXACT map. The three maps above are keyed by
  // product code/fabric/size and built first-one-wins, which mislabels any
  // consolidated DO carrying repeated product+fabric lines from DIFFERENT SOs
  // (INV-2607-060: 4 of 12 lines cited the wrong customer PO; three SOs' POs
  // never appeared while one appeared 3×). The refs were always sourced from
  // the DO — only the KEY was a guess. Keyed by productionOrderId there is
  // nothing to guess: one DO line, one invoice line, one answer.
  const refByPo = new Map<string, RefVal>();
  // productionOrderId → its salesOrderId, so a price/spec lookup can be scoped
  // to the invoice line's OWN sales order (see the SO-scoped maps above).
  const poToSo = new Map<string, string>();
  if (inv.deliveryOrderId) {
    const dRefRes = await db
      .prepare(
        `SELECT di.productionOrderId, di.productCode, di.fabricCode,
                di.sizeLabel, di.salesOrderNo,
                po.customerPOId, po.customerReference,
                po.salesOrderId, po.companySOId
           FROM delivery_order_items di
           LEFT JOIN production_orders po ON po.id = di.productionOrderId
          WHERE di.deliveryOrderId = ?`,
      )
      .bind(inv.deliveryOrderId)
      .all<{
        productionOrderId: string | null;
        productCode: string | null;
        fabricCode: string | null;
        sizeLabel: string | null;
        salesOrderNo: string | null;
        customerPOId: string | null;
        customerReference: string | null;
        salesOrderId: string | null;
        companySOId: string | null;
      }>();
    for (const d of dRefRes.results ?? []) {
      const so =
        soRefByKey.get(d.salesOrderId || "") ||
        soRefByKey.get(d.companySOId || "") ||
        soRefByKey.get(d.salesOrderNo || "");
      const rv: RefVal = {
        customerPOId: d.customerPOId || so?.customerPO || null,
        customerSOLine: so?.customerSOId || so?.customerSO || null,
        customerRefLine: d.customerReference || so?.reference || null,
        companySO: so?.companySO || d.companySOId || d.salesOrderNo || null,
      };
      // Exact, per-line. No first-one-wins: each DO line has its own entry.
      if (d.productionOrderId) {
        refByPo.set(d.productionOrderId, rv);
        if (d.salesOrderId) poToSo.set(d.productionOrderId, d.salesOrderId);
      }
      const code = (d.productCode ?? "").trim();
      const fab = (d.fabricCode ?? "").trim();
      const size = (d.sizeLabel ?? "").trim();
      if (code) {
        const tk = `${code}|${fab}|${size}`;
        const lk = `${code}|${fab}`;
        if (!refTight.has(tk)) refTight.set(tk, rv);
        if (!refLoose.has(lk)) refLoose.set(lk, rv);
        if (!refByCode.has(code)) refByCode.set(code, rv);
      }
    }
  } else if (!inv.salesOrderId) {
    // HK-0216 — an invoice converted from a consignment note has no DO / SO;
    // the link lives on consignment_notes.convertedInvoiceId. Its lines carry
    // no CN-item id, so refs key by product code, and a code taken from
    // several consignment orders lists every one of them.
    // Best-effort, like the invoice GET's CN lookup: a failed read prints blank refs.
    const cnRes = await db
      .prepare(
        `SELECT ci.productCode,
                COALESCE(po.companyCOId, co.companyCOId) AS companyCOId,
                co.customerCOId AS customerCOId, co.reference
           FROM consignment_items ci
           JOIN consignment_notes cn ON cn.id = ci.consignmentNoteId
           LEFT JOIN production_orders po ON po.id = ci.productionOrderId
           LEFT JOIN consignment_orders co ON co.id = COALESCE(po.consignmentOrderId, cn.consignmentOrderId)
          WHERE cn.convertedInvoiceId = ? AND ci.status IS DISTINCT FROM 'RETURNED'`,
      )
      .bind(invoiceId)
      .all<{
        productCode?: string | null; product_code?: string | null;
        companyCOId?: string | null; company_co_id?: string | null;
        customerCOId?: string | null; customer_co_id?: string | null;
        reference?: string | null;
      }>()
      .catch((err: unknown) => {
        console.error("[invoice-print-extras] source CN lookup failed:", err instanceof Error ? err.message : String(err));
        return { results: [] };
      });
    const byCode = new Map<string, { po: Set<string>; ref: Set<string>; co: Set<string> }>();
    const add = (set: Set<string>, v: string | null) => { if (v && v.trim()) set.add(v.trim()); };
    for (const r of cnRes.results ?? []) {
      const code = (r.productCode ?? r.product_code ?? "").trim();
      if (!code) continue;
      const acc = byCode.get(code) ?? { po: new Set(), ref: new Set(), co: new Set() };
      add(acc.po, r.customerCOId ?? r.customer_co_id ?? null);
      add(acc.ref, r.reference ?? null);
      add(acc.co, r.companyCOId ?? r.company_co_id ?? null);
      byCode.set(code, acc);
    }
    const join = (set: Set<string>) => [...set].join(", ") || null;
    for (const [code, acc] of byCode) {
      refByCode.set(code, { customerPOId: join(acc.po), customerSOLine: null, customerRefLine: join(acc.ref), companySO: join(acc.co) });
    }
  }

  const items: Record<string, InvoiceLineExtra> = {};
  const invItemsRes = await db
    .prepare(
      `SELECT id, productCode, fabricCode, sizeLabel,
              basePriceSen, divanPriceSen, legPriceSen,
              specialOrderPriceSen, totalHeightPriceSen, unitPriceSen,
              priceEdited, production_order_id
         FROM invoice_items WHERE invoiceId = ?`,
    )
    .bind(invoiceId)
    .all<{
      id: string;
      productCode: string | null;
      fabricCode: string | null;
      sizeLabel: string | null;
      basePriceSen: number | null;
      divanPriceSen: number | null;
      legPriceSen: number | null;
      specialOrderPriceSen: number | null;
      totalHeightPriceSen: number | null;
      // The CHARGE. Read-only here — nothing on this path may recompute it.
      unitPriceSen: number | null;
      priceEdited: number | null;
    }>();
  for (const r of invItemsRes.results ?? []) {
    const code = (r.productCode ?? "").trim();
    const fab = (r.fabricCode ?? "").trim();
    const size = (r.sizeLabel ?? "").trim();
    const poLink = readInvoiceItemPoLink(r as unknown as Record<string, unknown>);
    // PRICE/SPEC breakdown — the unfixed half of BUG-2026-07-17-001 (the REF
    // half below already keys by productionOrderId). Resolve to the line's OWN
    // sales order first (via its production order), so a product+fabric+size
    // shared across different SOs no longer grabs the wrong SO's base /
    // special-order / T.Height. Global product-code maps stay as the fallback
    // for legacy rows with no PO link.
    const soId = poLink ? poToSo.get(poLink) : undefined;
    const v =
      (soId
        ? tightBySo.get(`${soId}|${code}|${fab}|${size}`) ||
          looseBySo.get(`${soId}|${code}|${fab}`) ||
          byCodeBySo.get(`${soId}|${code}`)
        : undefined) ||
      tight.get(`${code}|${fab}|${size}`) ||
      loose.get(`${code}|${fab}`) ||
      byCode.get(code);
    // BUG-2026-07-17-001 — prefer the EXACT link the invoice now carries. The
    // code-keyed maps below stay ONLY as the fallback for legacy rows written
    // before invoice_items.production_order_id existed (and for the
    // bill-the-SO-lines fallback path, which has no DO line behind it). Once
    // those are backfilled this fallback should never fire.
    const rf =
      (poLink ? refByPo.get(poLink) : undefined) ||
      refTight.get(`${code}|${fab}|${size}`) ||
      refLoose.get(`${code}|${fab}`) ||
      refByCode.get(code);
    if (!r.id) continue;
    const edited = Number(r.priceEdited) === 1;
    const invBase = Number(r.basePriceSen) || 0;
    const invDivan = Number(r.divanPriceSen) || 0;
    const invLeg = Number(r.legPriceSen) || 0;
    const invSpecial = Number(r.specialOrderPriceSen) || 0;
    const invTotalHeight = Number(r.totalHeightPriceSen) || 0;
    if (v || rf || edited) {
      // Rule 1 — the charge is invoice_items.unitPriceSen and nothing else. An
      // edited line's own components sum to it by construction (the priceEdits
      // handler writes unitPriceSen = invoiceLineUnitSen of what was typed); a
      // non-edited line borrows the sales order's components, which may or may
      // not explain this invoice's charge — hence the verdict below. The old
      // code reported the SO's unitSen here, i.e. the backend could hand the
      // screen a "unit price" that was not the price being charged.
      const parts = {
        baseSen: edited ? invBase : (v?.baseSen ?? 0),
        divanSen: edited ? invDivan : (v?.divanSen ?? 0),
        legSen: edited ? invLeg : (v?.legSen ?? 0),
        specialSen: edited ? invSpecial : (v?.specialSen ?? 0),
        totalHeightSen: edited ? invTotalHeight : (v?.totalHeightSen ?? 0),
      };
      const chargedSen = r.unitPriceSen == null && edited
        ? invoiceLineUnitSen(parts)
        : Number(r.unitPriceSen) || 0;
      items[r.id] = {
        itemCategory: v?.itemCategory ?? null,
        gapInches: v?.gapInches ?? null,
        divanHeightInches: v?.divanHeightInches ?? null,
        legHeightInches: v?.legHeightInches ?? null,
        totalHeightInches: v?.totalHeightInches ?? null,
        specialOrder: v?.specialOrder ?? null,
        ...parts,
        unitSen: chargedSen,
        buildUpReconciles: invoiceBuildUpReconciles(parts, chargedSen),
        customerPOId: rf?.customerPOId ?? null,
        customerSOLine: rf?.customerSOLine ?? null,
        customerRefLine: rf?.customerRefLine ?? null,
        companySO: rf?.companySO ?? null,
      };
    }
  }

  let noteAdjustSen = 0;
  try {
    await ensureCnAllocations(db as unknown as Parameters<typeof ensureCnAllocations>[0]);
    const n = await db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(totalAmount), 0) FROM ${CN_PER_INVOICE_SQL} credit_notes WHERE invoiceId = ? AND status IN ('APPROVED','POSTED')) AS cn_sen,
           (SELECT COALESCE(SUM(totalAmount), 0) FROM debit_notes WHERE invoiceId = ? AND status = 'POSTED') AS dn_sen`,
      )
      .bind(invoiceId, invoiceId)
      .first<Record<string, unknown>>();
    noteAdjustSen = (Number(n?.cnSen ?? n?.cn_sen) || 0) - (Number(n?.dnSen ?? n?.dn_sen) || 0);
  } catch {
    /* notes unreadable → the stored totals print, as before */
  }

  // Payments received (review H1-6) — read-only, best-effort: an unreadable
  // receipt table just prints the invoice without the block's detail rows.
  const paidSen = Number(inv.paidAmount ?? inv.paid_amount) || 0;
  const payments = await loadInvoicePrintPayments(db, invoiceId, inv.customerId ?? inv.customer_id ?? null, paidSen);

  return { customerSO, customerRef, priceByCode, items, noteAdjustSen, payments, paidSen };
}

/**
 * The payment rows for the invoice print: official receipts allocated to it
 * (receipt number + the amount allocated to THIS invoice) and payments
 * recorded straight on the invoice. Shaped by `invoicePaymentLines`, which
 * reconciles to the stored paidAmount. Never writes.
 */
export async function loadInvoicePrintPayments(
  db: DbLike,
  invoiceId: string,
  customerId: string | null,
  paidSen: number,
): Promise<InvoicePrintPayment[]> {
  const receipts: ReceiptAllocationRow[] = [];
  const direct: DirectPaymentRow[] = [];
  try {
    if (customerId) {
      const res = await db
        .prepare(
          `SELECT receiptNumber, date, status, allocations FROM payment_records
            WHERE customerId = ? AND allocations LIKE ?`,
        )
        .bind(customerId, `%${invoiceId}%`)
        .all<Record<string, unknown>>();
      for (const r of res.results ?? []) {
        let allocs: unknown = [];
        try {
          allocs = JSON.parse(String(r.allocations ?? "[]"));
        } catch {
          allocs = [];
        }
        if (!Array.isArray(allocs)) continue;
        const amountSen = allocs
          .filter((a) => a && (a as { invoiceId?: unknown }).invoiceId === invoiceId)
          .reduce((s, a) => s + (Number((a as { amount?: unknown }).amount) || 0), 0);
        if (!amountSen) continue;
        receipts.push({
          receiptNumber: String(r.receiptNumber ?? r.receipt_number ?? ""),
          date: String(r.date ?? ""),
          status: (r.status as string | null) ?? null,
          amountSen,
        });
      }
    }
    const dp = await db
      .prepare("SELECT date, amountSen, method, reference FROM invoice_payments WHERE invoiceId = ?")
      .bind(invoiceId)
      .all<Record<string, unknown>>();
    for (const d of dp.results ?? []) {
      direct.push({
        date: String(d.date ?? ""),
        amountSen: Number(d.amountSen ?? d.amount_sen) || 0,
        method: (d.method as string | null) ?? null,
        reference: (d.reference as string | null) ?? null,
      });
    }
  } catch {
    /* unreadable → only the reconciling row below */
  }
  return invoicePaymentLines(receipts, direct, paidSen);
}
