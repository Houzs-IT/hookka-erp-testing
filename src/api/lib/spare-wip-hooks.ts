// How the order and production routes use spare WIP: who is acting, giving
// pieces to an order with everything that must be refreshed after it, and
// marking the cards on screen. The rules are in spare-wip.ts, the writes in
// spare-wip-store.ts.
import type { Context } from "hono";
import type { Env } from "../worker";
import { getOrgId } from "./tenant";
import { loadDeadStockDays } from "./dead-stock-marks";
import { refreshCurrentDepartment } from "./po-current-department";
import { invalidateOrderCascadeSnapshots } from "./snapshot";
import { invalidateProductionListCaches } from "./po-list-cache";
import { emitAudit } from "./audit";
import type { FinishedGiven } from "./fg-offer";
import { loadSpareMakers, offerStock, type StockOffer } from "./work-order-stock";
import { freshReads } from "./worker-perf";
import {
  allocateSpareToOrder, describeAllocation, loadSpareMarks,
  type SpareActor, type SpareAllocation, type SpareMark,
} from "./spare-wip-store";

/** The signed-in user. The name is looked up, never taken from the request. */
export async function spareActor(c: Context<Env>, db: D1Database = c.var.DB): Promise<SpareActor> {
  const id = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  if (!id) return { id: null, name: null };
  const u = await db
    .prepare("SELECT displayName, email FROM users WHERE id = ? LIMIT 1")
    .bind(id)
    .first<{ displayName: string | null; email: string | null }>();
  return { id, name: u?.displayName || u?.email || null };
}

export type SpareResult = SpareAllocation & { notes: string[] };

/**
 * Give an order the spare pieces that fit, then refresh its production orders
 * and the sheets. With `statusChangeId` the outcome is added to that line of
 * the order's history, a failure included. Never throws.
 */
export async function giveSpareToOrder(
  c: Context<Env>,
  salesOrderId: string,
  statusChangeId?: string | null,
  // Called right after the save that made the order's steps or freed the pieces.
  // Never a `fewTrips` handle: a lost race has to read the held cards again.
  db: D1Database = freshReads(c.var.DB),
  actor?: SpareActor,
): Promise<SpareResult> {
  let result: SpareAllocation = { used: [], failures: [] };
  try {
    const orgId = getOrgId(c);
    // Loaded here because production-orders/_helpers.ts uses this file too.
    const { recomputePoStatusAndProgress } = await import("../routes/production-orders/_helpers");
    result = await allocateSpareToOrder(db, {
      orgId,
      salesOrderId,
      actor: actor ?? (await spareActor(c, db)),
      afterPo: async (poId) => {
        await recomputePoStatusAndProgress(db, poId);
        await refreshCurrentDepartment(db, poId, new Date().toISOString());
      },
    });
    if (result.used.length > 0) {
      await invalidateOrderCascadeSnapshots(db, orgId, "sales");
      await invalidateProductionListCaches(c, orgId);
    }
  } catch (e) {
    console.error(`[spare-wip] SO ${salesOrderId}: order saved, spare step failed`, e);
    result.failures.push("Spare WIP could not be fully updated for this order. Check its production steps.");
  }
  const notes = describeAllocation(result);
  if (statusChangeId && notes.length > 0) {
    try {
      const row = await db
        .prepare("SELECT autoActions FROM so_status_changes WHERE id = ?")
        .bind(statusChangeId)
        .first<{ autoActions: string | null }>();
      const before: unknown = JSON.parse(row?.autoActions || "[]");
      await db
        .prepare("UPDATE so_status_changes SET autoActions = ? WHERE id = ?")
        .bind(JSON.stringify([...(Array.isArray(before) ? before : []), ...notes]), statusChangeId)
        .run();
    } catch (e) {
      console.error(`[spare-wip] SO ${salesOrderId}: history line not updated`, e);
    }
  }
  return { ...result, notes };
}

/**
 * After stock came in, came back, or an order became free to take some: offer
 * it to everybody waiting. Returns a line per piece given, for the screen or
 * the order's history. Never throws: what happened before it is saved.
 */
export async function offerStockToOrders(c: Context<Env>, pick: StockOffer): Promise<string[]> {
  if (pick.codes?.length === 0 || pick.wantedBy?.length === 0) return [];
  try {
    const out = await offerStock(c.var.DB, getOrgId(c), await spareActor(c), pick);
    if (out.used.length > 0) await invalidateProductionListCaches(c, getOrgId(c));
    return describeAllocation(out);
  } catch (e) {
    console.error("[spare-wip] the stock could not be offered to waiting orders", e);
    return ["Spare WIP could not be offered to the waiting orders. Check the need list."];
  }
}

/** The found finished pieces go to the open orders that wait for them. The
 *  stock is saved already: a failure here is logged, never shown as an error. */
export async function offerFinishedToOrders(c: Context<Env>): Promise<FinishedGiven[]> {
  try {
    const { offerFinished } = await import("./fg-offer");
    const given = await offerFinished(c.var.DB, getOrgId(c), await spareActor(c));
    for (const id of new Set(given.map((g) => g.salesOrderId))) {
      await emitAudit(c, { resource: "sales-orders", resourceId: id, action: "dead-stock-used", after: { given: given.filter((g) => g.salesOrderId === id) } });
    }
    if (given.length > 0) await warmPendingDelivery(c);
    return given;
  } catch (e) {
    console.error("[fg-offer] the finished pieces stay on the shelf", e);
    return [];
  }
}

/** Pending Delivery shows its older copy once after a change. Read it here,
 *  behind the answer, so the next person sees the filled orders. The copy is
 *  never deleted: building it again takes about 25 seconds. */
async function warmPendingDelivery(c: Context<Env>): Promise<void> {
  try {
    const ctx = c.executionCtx;
    const { loadDeliveryReadyPlanning } = await import("../routes/delivery-orders");
    ctx.waitUntil(loadDeliveryReadyPlanning(c).catch((e) => console.error("[fg-offer] Pending Delivery not refreshed", e)));
  } catch {
    /* No Worker runtime (tests): the next view refreshes it. */
  }
}

/** After pieces moved or were written off: the orders' status and department,
 *  the sheets, then stock for the orders that need a piece again. The change is
 *  saved already, so nothing here may fail it. */
export async function refreshAfterPieces(c: Context<Env>, poIds: string[], wantedBy: string[]): Promise<void> {
  const db = freshReads(c.var.DB);
  try {
    // Loaded here because production-orders/_helpers.ts uses this file too.
    const { recomputePoStatusAndProgress } = await import("../routes/production-orders/_helpers");
    for (const poId of new Set(poIds)) {
      await recomputePoStatusAndProgress(db, poId);
      await refreshCurrentDepartment(db, poId, new Date().toISOString());
    }
    await offerStockToOrders(c, { wantedBy: [...new Set(wantedBy)] });
    await invalidateOrderCascadeSnapshots(db, getOrgId(c), "sales");
    await invalidateProductionListCaches(c, getOrgId(c));
  } catch (e) {
    console.error("[order-pieces] saved, but the orders could not be refreshed", e);
  }
}

type MarkedCard = { id: string; fromSpare?: string; fromSpareOn?: string; fromSpareBy?: string; fromSpareAt?: string };
type MarkedOrder = { id?: string; productCode?: string; jobCards?: MarkedCard[] };

/** Everything the dead stock marks on screen are made of. */
export type SpareLook = {
  marks: Map<string, SpareMark>;
  finished: Map<string, string>;
  makers: Map<string, { name: string; date: string }>;
};

/** `shown` names the marks somebody will see: only their makers are looked up. */
export async function loadSpareLook(db: D1Database, shown: (marks: Map<string, SpareMark>) => SpareMark[]): Promise<SpareLook> {
  const [marks, finished] = await Promise.all([loadSpareMarks(db, null, "ALL"), loadDeadStockDays(db)]);
  return { marks, finished, makers: await loadSpareMakers(db, shown(marks)) };
}

function applySpareLook(orders: MarkedOrder[], { marks, finished, makers }: SpareLook): void {
  for (const o of orders) {
    if (o.id && finished.has(o.id)) {
      for (const card of o.jobCards ?? []) {
        card.fromSpare = o.productCode || "Finished";
        card.fromSpareOn = finished.get(o.id);
      }
      continue;
    }
    for (const card of o.jobCards ?? []) {
      const mark = marks.get(card.id);
      if (!mark) continue;
      card.fromSpare = mark.wipCode;
      const maker = makers.get(mark.useId);
      if (maker) {
        card.fromSpareBy = maker.name;
        card.fromSpareAt = maker.date;
      }
    }
  }
}

/** What `look` writes on the cards of each production order, as one text per order. */
export function spareTexts(look: SpareLook): Map<string, string> {
  const cards = new Map<string, MarkedCard[]>([...look.finished.keys()].map((poId) => [poId, [{ id: "any" }]]));
  for (const m of look.marks.values()) cards.set(m.poId, [...(cards.get(m.poId) ?? []), { id: m.jobCardId }]);
  const orders = [...cards].map(([id, jobCards]) => ({ id, jobCards: jobCards.sort((a, b) => (a.id < b.id ? -1 : 1)) }));
  applySpareLook(orders, look);
  return new Map(orders.map((o) => [o.id, JSON.stringify(o.jobCards)]));
}

/** Sets `fromSpare` (the piece's code), and who made it and when if a production
 *  order made it, on every card a spare piece finished, and on every card of an
 *  order that is itself finished dead stock. A
 *  read failure leaves the marks off; it must not take the sheet down. */
export async function stampSpareMarks(db: D1Database, orders: MarkedOrder[], look?: SpareLook): Promise<void> {
  if (!orders.some((o) => o.jobCards && o.jobCards.length > 0)) return;
  try {
    applySpareLook(
      orders,
      look ?? (await loadSpareLook(db, (marks) => orders.flatMap((o) => o.jobCards ?? []).flatMap((card) => marks.get(card.id) ?? []))),
    );
  } catch (e) {
    console.error("[spare-wip] marks could not be read", e);
  }
}
