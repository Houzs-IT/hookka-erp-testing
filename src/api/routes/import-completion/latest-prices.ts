// ---------------------------------------------------------------------------
// POST /api/import/orders-to-latest-prices?from=&to=&offset=&limit=&dryRun=
//
// Owner 2027-01-01: every December sales order follows the customer's LATEST
// price, also the ones already invoiced, as long as no money has come in.
//
// Each line is priced the way a new order of today is (createLinePricer, the
// customer's own option prices, the sofa set price), for an order that the
// ordinary edit refuses because production started or it is invoiced. Prices
// only: nothing that production reads is written.
//
// Left alone: service orders, cancelled and closed orders, and an order with an
// invoice on which money was received. A surcharge the lists cannot name stays
// as it is and is reported.
//
// The invoices are NOT written here. `invoices` lists the price edits that bring
// each unpaid invoice to its order; the caller sends them to PUT /api/invoices/:id,
// which also corrects the ledger and what the customer owes. Orders first, then
// invoices. A dry run unless dryRun=false. Running it again changes nothing.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../../worker";
import { requirePermission } from "../../lib/rbac";
import { getOrgId } from "../../lib/tenant";
import { emitAudit } from "../../lib/audit";
import { fewTrips } from "../../lib/db-reads";
import { createLinePricer, type LinePricer } from "../../lib/line-pricer";
import { runSofaComboPass, seatHeightOf } from "../../lib/sofa-combo-pass";
import { loadHeightsConfig, specialsByCustomer } from "../../lib/specials-config";
import { resolveSoItemIdsForPoIds } from "../../lib/invoice-so-item-link";
import { invalidateHubChangeSnapshots } from "../../lib/snapshot";
import { genOverrideId } from "../sales-orders/_helpers";
import { calculateUnitPrice, calculateLineTotalWithDiscount } from "../../../lib/pricing";
import { deriveHeightSurchargeSen, parseHeightLabelInches, type CfgHeight } from "../../../lib/height-surcharge";
import {
  deriveSpecialOrderSurchargeSen,
  parseSpecialOrderTokens,
  type CfgSpecial,
  type CustomSpecialInput,
} from "../../../lib/special-order-surcharge";
import { specialOrderOptions } from "../../../lib/pricing-options";
import { resolveTotalHeightPriceSen } from "../../../lib/total-height-surcharge";
import { todayYmdMY } from "../../../lib/utils";

const app = new Hono<Env>();

type Row = Record<string, unknown>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown) => Number(v) || 0;
const text = (v: unknown) => (v == null ? "" : String(v));
const yes = (v: unknown) => v === true || Number(v) === 1;
const marks = (list: unknown[]) => list.map(() => "?").join(",");

/** A height the list names, or no height at all. Anything else has no known price. */
const listed = (list: CfgHeight[] | null, inches: unknown, stored: number) =>
  num(inches) > 0 ? (list ?? []).some((e) => parseHeightLabelInches(e.value) === num(inches)) : stored === 0;

function specialSen(line: Row, list: CfgSpecial[] | null): number | null {
  const words = text(line.specialOrder);
  let typed: CustomSpecialInput[] = [];
  try {
    const raw = typeof line.customSpecials === "string" ? JSON.parse(line.customSpecials || "[]") : line.customSpecials;
    if (Array.isArray(raw)) typed = raw as CustomSpecialInput[];
  } catch {
    return null;
  }
  const known = (name: string) => (list ?? []).some((e) => e.value === name) || specialOrderOptions.some((o) => o.name === name);
  if (!parseSpecialOrderTokens(words).every(known)) return null;
  if (/OTHER\s*:/i.test(words) && !typed.some((t) => num(t?.surchargeSen) > 0)) return null;
  if (!words.trim() && typed.length === 0 && num(line.specialOrderPriceSen) > 0) return null;
  return deriveSpecialOrderSurchargeSen(words, typed, list);
}

app.post("/orders-to-latest-prices", async (c) => {
  const denied = (await requirePermission(c, "sales-orders", "update")) ?? (await requirePermission(c, "invoices", "update"));
  if (denied) return denied;
  const from = c.req.query("from") ?? "";
  const to = c.req.query("to") ?? "";
  if (!DAY.test(from) || !DAY.test(to)) {
    return c.json({ success: false, error: "from and to are needed, as YYYY-MM-DD" }, 400);
  }
  const dryRun = c.req.query("dryRun") !== "false";
  const offset = Math.max(0, num(c.req.query("offset")));
  const limit = Math.min(60, Math.max(1, num(c.req.query("limit")) || 40));
  const db = c.var.DB;
  const reads = fewTrips(db);
  const orgId = getOrgId(c);
  const today = todayYmdMY();

  const all = (
    await db
      .prepare(
        `SELECT * FROM sales_orders
          WHERE (orgId = ? OR orgId IS NULL) AND status NOT IN ('CANCELLED', 'CLOSED')
            AND companySODate >= ? AND companySODate <= ?
          ORDER BY id`,
      )
      .bind(orgId, from, `${to}T99`)
      .all<Row>()
  ).results ?? [];
  const orders = all.filter((so) => !yes(so.isServiceOrder));
  const page = orders.slice(offset, offset + limit);
  const next = offset + limit < orders.length ? offset + limit : null;
  if (page.length === 0) return c.json({ success: true, dryRun, orders: orders.length, next: null, lines: [], invoices: [], kept: [], paid: [] });

  const ids = page.map((so) => text(so.id));
  const [itemRes, invoiceRes] = await Promise.all([
    db.prepare(`SELECT * FROM sales_order_items WHERE salesOrderId IN (${marks(ids)}) ORDER BY salesOrderId, lineNo`).bind(...ids).all<Row>(),
    // An invoice names one order, but may bill others through its delivery order.
    db
      .prepare(
        `SELECT DISTINCT so.id AS "soId", i.id AS "id", i.invoiceNo AS "invoiceNo", i.status AS "status", i.paidAmount AS "paidAmount"
           FROM sales_orders so
           JOIN invoices i ON i.status <> 'CANCELLED' AND (
                i.salesOrderId = so.id OR i.deliveryOrderId IN (
                  SELECT di.deliveryOrderId FROM delivery_order_items di
                    JOIN production_orders po ON po.id = di.productionOrderId
                   WHERE po.salesOrderId = so.id))
          WHERE so.id IN (${marks(ids)})`,
      )
      .bind(...ids)
      .all<Row>(),
  ]);
  const invoices = invoiceRes.results ?? [];
  const money = invoices.filter((i) => !["SENT", "DRAFT"].includes(text(i.status)) || num(i.paidAmount) > 0);
  const paid = new Set(money.map((i) => text(i.soId)));

  const pricers = new Map<string, LinePricer>();
  const heights = new Map<string, ReturnType<typeof loadHeightsConfig>>();
  const bedSpecials = specialsByCustomer(reads);
  const sofaSpecials = specialsByCustomer(reads, "sofaSpecials");
  const lines: Row[] = [];
  const kept: Row[] = [];
  const priced = new Map<string, { base: number; divan: number; leg: number; totalHeight: number; special: number; unit: number }>();
  const saves: { so: Row; total: number; changed: Row[] }[] = [];

  for (const so of page) {
    const soId = text(so.id);
    const customer = text(so.customerId);
    if (paid.has(soId)) continue;
    if (!pricers.has(customer)) pricers.set(customer, createLinePricer(reads, customer, today));
    if (!heights.has(customer)) heights.set(customer, loadHeightsConfig(reads, customer || null));
    const pricer = pricers.get(customer)!;
    const [lists, bed, sofa] = await Promise.all([heights.get(customer)!, bedSpecials(customer), sofaSpecials(customer)]);
    const stored = (itemRes.results ?? []).filter((r) => text(r.salesOrderId) === soId);

    const fresh = await Promise.all(
      stored.map(async (r) => {
        const isSofa = text(r.itemCategory) === "SOFA";
        const keep = (field: string) => kept.push({ so: so.companySOId, product: r.productCode, field, sen: num(r[field]) });
        const legs = isSofa ? (lists.sofaLegHeights ?? lists.legHeights) : lists.legHeights;
        const divanKnown = listed(lists.divanHeights, r.divanHeightInches, num(r.divanPriceSen));
        const legKnown = listed(legs, r.legHeightInches, num(r.legPriceSen));
        const special = specialSen(r, isSofa ? sofa : bed);
        if (!divanKnown) keep("divanPriceSen");
        if (!legKnown) keep("legPriceSen");
        if (special === null) keep("specialOrderPriceSen");
        const line = {
          id: text(r.id),
          productId: (r.productId as string) ?? null,
          productCode: (r.productCode as string) ?? null,
          itemCategory: (r.itemCategory as string) ?? null,
          sizeCode: (r.sizeCode as string) ?? null,
          sizeLabel: (r.sizeLabel as string) ?? null,
          fabricCode: (r.fabricCode as string) ?? null,
          quantity: num(r.quantity),
          discountSen: num(r.discountSen),
          divanPriceSen: divanKnown ? deriveHeightSurchargeSen(r.divanHeightInches as number, lists.divanHeights) : num(r.divanPriceSen),
          legPriceSen: legKnown ? deriveHeightSurchargeSen(r.legHeightInches as number, legs) : num(r.legPriceSen),
          totalHeightPriceSen: divanKnown && legKnown && lists.totalHeights
            ? resolveTotalHeightPriceSen(undefined, r.gapInches as number, r.divanHeightInches as number, r.legHeightInches as number, lists.totalHeights, false)
            : num(r.totalHeightPriceSen),
          specialOrderPriceSen: special ?? num(r.specialOrderPriceSen),
          // 0 = take it from the lists; the stored price only when they have none.
          basePriceSen: await pricer.price({
            productId: r.productId as string,
            category: r.itemCategory as string,
            fabricCode: r.fabricCode as string,
            seatHeight: seatHeightOf(undefined, r.sizeCode as string, r.sizeLabel as string),
            incomingSen: 0,
            shownSen: num(r.basePriceSen),
          }),
          unitPriceSen: 0,
          lineTotalSen: 0,
        };
        line.unitPriceSen = calculateUnitPrice(line);
        line.lineTotalSen = calculateLineTotalWithDiscount(line.unitPriceSen, line.quantity, line.discountSen);
        return line;
      }),
    );
    await runSofaComboPass(reads, customer, fresh, [], today, true);

    const changed: Row[] = [];
    fresh.forEach((f, i) => {
      const r = stored[i];
      priced.set(f.id, { base: f.basePriceSen, divan: f.divanPriceSen, leg: f.legPriceSen, totalHeight: f.totalHeightPriceSen, special: f.specialOrderPriceSen, unit: f.unitPriceSen });
      const fields = ["basePriceSen", "divanPriceSen", "legPriceSen", "totalHeightPriceSen", "specialOrderPriceSen", "unitPriceSen", "lineTotalSen"] as const;
      const moved = fields.filter((k) => num(r[k]) !== f[k]);
      if (moved.length === 0) return;
      changed.push({
        so: so.companySOId, customer: so.customerName, status: so.status, itemId: f.id, line: i, product: f.productCode,
        category: f.itemCategory, size: f.sizeCode, fabric: f.fabricCode, qty: f.quantity, special: r.specialOrder,
        was: Object.fromEntries(fields.map((k) => [k, num(r[k])])),
        now: Object.fromEntries(fields.map((k) => [k, f[k]])),
      });
    });
    if (changed.length === 0) continue;
    lines.push(...changed);
    saves.push({ so, changed, total: fresh.reduce((sum, f) => sum + f.lineTotalSen, 0) });
  }

  // What each unpaid invoice has to become, line by line.
  const open = [...new Map(invoices.filter((i) => !paid.has(text(i.soId))).map((i) => [text(i.id), i])).values()];
  const invoiceEdits: Row[] = [];
  if (open.length > 0) {
    const openIds = open.map((i) => text(i.id));
    const billed =
      (
        await db
          .prepare(`SELECT *, so_item_id AS "soLine", production_order_id AS "poLine" FROM invoice_items WHERE invoiceId IN (${marks(openIds)})`)
          .bind(...openIds)
          .all<Row>()
      ).results ?? [];
    const byPo = await resolveSoItemIdsForPoIds(db, billed.filter((b) => !b.soLine && b.poLine).map((b) => text(b.poLine)));
    for (const inv of open) {
      const mine = billed.filter((b) => text(b.invoiceId) === text(inv.id));
      const noLink = mine.filter((b) => !b.soLine && !byPo.get(text(b.poLine))?.soItemId).map((b) => b.productCode);
      const edits = mine.flatMap((b) => {
        const p = priced.get(text(b.soLine) || (byPo.get(text(b.poLine))?.soItemId ?? ""));
        if (!p || p.unit === num(b.unitPriceSen)) return [];
        return [{
          id: b.id, product: b.productCode, qty: num(b.quantity), wasUnitSen: num(b.unitPriceSen), unitSen: p.unit, handSet: num(b.priceEdited) === 1,
          baseSen: p.base, divanSen: p.divan, legSen: p.leg, totalHeightSen: p.totalHeight, specialSen: p.special, discountSen: num(b.discountSen),
        }];
      });
      if (edits.length || noLink.length) invoiceEdits.push({ id: inv.id, invoiceNo: inv.invoiceNo, status: inv.status, edits, noLink });
    }
  }

  if (!dryRun && saves.length > 0) {
    const now = new Date().toISOString();
    const userId = c.get("userId" as never) as string | undefined;
    for (const { so, total, changed } of saves) {
      await db.batch([
        ...changed.flatMap((ch) => {
          const p = ch.now as Record<string, number>;
          return [
            db
              .prepare(
                `UPDATE sales_order_items SET basePriceSen = ?, divanPriceSen = ?, legPriceSen = ?, totalHeightPriceSen = ?,
                        specialOrderPriceSen = ?, unitPriceSen = ?, lineTotalSen = ? WHERE id = ? AND salesOrderId = ?`,
              )
              .bind(p.basePriceSen, p.divanPriceSen, p.legPriceSen, p.totalHeightPriceSen, p.specialOrderPriceSen, p.unitPriceSen, p.lineTotalSen, ch.itemId, so.id),
            db
              .prepare(
                `INSERT INTO price_overrides (id, soId, soNumber, lineIndex, originalPrice, overridePrice, reason, approvedBy, timestamp)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(genOverrideId(), so.id, text(so.companySOId), ch.line, (ch.was as Record<string, number>).unitPriceSen, p.unitPriceSen, `Customer's latest price, orders ${from} to ${to}`, userId ?? "Admin", now),
          ];
        }),
        db.prepare("UPDATE sales_orders SET subtotalSen = ?, totalSen = ?, updated_at = ? WHERE id = ?").bind(total, total, now, so.id),
      ]);
      await emitAudit(c, {
        resource: "sales-orders", resourceId: text(so.id), action: "price-change",
        before: { totalSen: so.totalSen, lines: changed.map((ch) => ({ id: ch.itemId, ...(ch.was as Row) })) },
        after: { totalSen: total, lines: changed.map((ch) => ({ id: ch.itemId, ...(ch.now as Row) })) },
      });
    }
    await invalidateHubChangeSnapshots(db, orgId, "sales").catch(() => undefined);
  }
  return c.json({
    success: true, dryRun, orders: orders.length, next, lines, invoices: invoiceEdits, kept,
    paid: page.filter((so) => paid.has(text(so.id))).map((so) => so.companySOId),
  });
});

export default app;
