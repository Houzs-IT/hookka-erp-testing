// ---------------------------------------------------------------------------
// order-pieces — a finished piece that stands in WIP for one order: give it to
// another order (Swap), or take it out of stock (Damaged, count correction...).
// Rules: docs/PRODUCTION-ORDER-MODULE.md, "Swap and damaged pieces".
//
// SWAP exchanges what is recorded on two sets of job cards: the piece's card
// and the steps under it, against the same steps of the order that receives it.
// Who, when, labour and the material marks go with the piece. Nothing is added
// or removed, so nothing can be lost or counted twice; a step the receiving
// order had finished goes back the other way.
//
// TAKING OUT puts the cards back to WAITING. Labour rows and issued material stay
// under a new name, so making the piece again books both again. It is the mirror
// of an adjustment IN: the same pieces fit, all their earlier steps go too.
//
// Two traps, both covered by tests:
//   - the WIP cascade skips a completion that looks like a replay of the last
//     one in wip_cascade_log, so putting a card back must be logged there;
//   - an order with issued material but no material mark counts as fully issued
//     (loadConsumeState), so a mark that leaves must leave another one behind.
// ---------------------------------------------------------------------------
import { todayYmdMY } from "../../lib/utils";
import type { ScopeSql } from "./customer-scope";
import type { FinishedPiece, OrderPieceError, OutOrders, SwapCandidates, SwapResult } from "../../lib/order-piece-types";
import { ensureDeadStockTable, loadDeadStockOrderIds } from "./dead-stock-marks";
import { freshReads } from "./db-reads";
import { ensureJobCardCompletedAt } from "./job-card-completed-at";
import { buildJobCardEventStatement } from "./job-card-events";
import { loadProductModels, orderPartOf } from "./order-part";
import { loadIssuedCards } from "./outsource-issue";
import {
  computeRequiredLines, ensureLaborPostMarksTable, ensureRmConsumeMarksTable, loadConsumeState, sliceKey,
  type PoConsumeState, type ProductionOrderRow, type RequiredLine,
} from "./po-cost-cascade";
import { cardsCoveredBy, partFromWipKey, spareDeptName, spareFits, spareKey, type SpareSpec } from "./spare-wip";
import {
  ensureSpareWipTables, loadSpareCatalog, loadSpareVariantConfig, wipDelta,
  type DamagedPiece, type ShortLine, type SpareActor, type SpareAdjustmentLine, type SpareAdjustmentSaved, type SpareCatalog, type SpareVariantConfig,
} from "./spare-wip-store";
import { isWipActive, isWipDone, poWipStanding, wipCardQty, wipDownstreamCards } from "./wip-expected";
import { enforcedSequenceBlockers } from "./sequence-lock-scope";
import { specOfCard } from "./work-order-stock";
import { abortIf, col, ensureWorkOrderTables, loadPartStockOrderIds, num, str, type Row } from "./work-order-tables";
import { bumpWorkers, workersOnCards } from "./worker-pack-version";

export const PIECE_DEPTS = ["WOOD_CUT", "FOAM_CUTTING", "FOAM", "FRAMING", "WEBBING"];
/** An order due within this many days, or late, keeps its pieces. */
const KEEP_DAYS = 5;
export const MAX_PAIRS = 50;
/** A phone report with no answer after this long was cut off (work-order-scan.ts). */
const REPORT_MS = 2 * 60 * 1000;

const marks = (list: unknown[]): string => list.map(() => "?").join(",");
const uniq = (list: string[]): string[] => [...new Set(list.filter(Boolean))];
const chunks = <T,>(list: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const inFive = (dept: string): boolean => PIECE_DEPTS.includes(dept);
const day = (ymd: string): string =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const lastKeptDay = (): string => {
  const d = new Date(`${todayYmdMY()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + KEEP_DAYS);
  return d.toISOString().slice(0, 10);
};

type Card = {
  id: string; productionOrderId: string; departmentCode: string; deptName: string; sequence: number; status: string;
  wipKey: string; wipLabel: string; wipType: string; wipQty: number; branchKey: string; row: Row;
};
type Order = {
  id: string; poNo: string; docId: string; docNo: string; docType: "sales-orders" | "consignment-orders"; customer: string; delivery: string;
  /** Why no piece of this order may move at all. */
  closed: string;
  held: boolean; onDelivery: boolean;
  row: Row; cards: Card[];
  /** The steps finished from dead stock, and the piece that finished them. */
  fromStock: Map<string, StockUse>; issued: Set<string>;
};
type StockUse = { id: string; spareId: string; wipCode: string; qty: number; soId: string; soNo: string };
type Book = { orders: Map<string, Order>; catalog: SpareCatalog; config: SpareVariantConfig; models: Map<string, string> };

const toCard = (r: Row): Card => {
  const dept = str(col(r, "department_code")).toUpperCase();
  return {
    id: str(r.id), productionOrderId: str(col(r, "production_order_id")), departmentCode: dept,
    deptName: inFive(dept) ? spareDeptName(dept) : str(col(r, "department_name")) || dept,
    sequence: num(r.sequence), status: str(r.status), wipKey: str(col(r, "wip_key")), wipLabel: str(col(r, "wip_label")).trim(),
    wipType: str(col(r, "wip_type")).toUpperCase(), wipQty: num(col(r, "wip_qty")), branchKey: str(col(r, "branch_key")), row: r,
  };
};

async function ensureTables(db: D1Database): Promise<void> {
  await ensureSpareWipTables(db);
  await ensureWorkOrderTables(db);
  await ensureDeadStockTable(db);
  await ensureJobCardCompletedAt(db as Parameters<typeof ensureJobCardCompletedAt>[0]);
  await ensureRmConsumeMarksTable(db);
  await ensureLaborPostMarksTable(db);
}

async function loadOrders(db: D1Database, orgId: string, poIds: string[], allDepts = false): Promise<Map<string, Order>> {
  const out = new Map<string, Order>();
  if (poIds.length === 0) return out;
  const all = async (sql: (inIds: string) => string): Promise<Row[]> =>
    (await Promise.all(chunks(poIds, 500).map((ids) => db.prepare(sql(marks(ids))).bind(...ids).all<Row>()))).flatMap((r) => r.results ?? []);
  const [pos, cards, delivering, stock, dead, extras] = await Promise.all([
    all((x) => `SELECT po.*, COALESCE(so.status, co.status) AS doc_status, so.is_service_order AS doc_service,
                       COALESCE(so.customer_delivery_date, co.customer_delivery_date) AS doc_due,
                       COALESCE(so.hookka_expected_dd, co.hookka_expected_dd) AS doc_expected${allDepts ? `,
                       CASE WHEN po.item_category = 'SOFA' THEN
                         (SELECT COUNT(*) FROM production_orders sib
                           WHERE COALESCE(sib.sales_order_id, sib.consignment_order_id) = COALESCE(po.sales_order_id, po.consignment_order_id)
                             AND COALESCE(sib.fabric_code, '') = COALESCE(po.fabric_code, '') AND sib.status <> 'CANCELLED') ELSE 1 END AS set_orders` : ""}
                  FROM production_orders po
                  LEFT JOIN sales_orders so ON so.id = po.sales_order_id
                  LEFT JOIN consignment_orders co ON co.id = po.consignment_order_id
                 WHERE po.id IN (${x})`),
    all((x) => `SELECT * FROM job_cards WHERE production_order_id IN (${x}) ORDER BY sequence, id`),
    all((x) => `SELECT DISTINCT i.production_order_id FROM delivery_order_items i JOIN delivery_orders d ON d.id = i.delivery_order_id
                 WHERE d.status <> 'CANCELLED' AND i.production_order_id IN (${x})`),
    all((x) => `SELECT c.job_card_id, u.id AS use_id, u.spare_id, u.wip_code, u.qty, u.sales_order_id, u.sales_order_no FROM spare_wip_use_cards c JOIN spare_wip_uses u ON u.id = c.use_id
                 WHERE c.active = 1 AND u.po_id IN (${x})`),
    loadDeadStockOrderIds(db),
    loadPartStockOrderIds(db),
  ]);
  const cardsOf = new Map<string, Card[]>();
  for (const r of cards) {
    const c = toCard(r);
    cardsOf.set(c.productionOrderId, [...(cardsOf.get(c.productionOrderId) ?? []), c]);
  }
  const issued = new Set<string>();
  const checked = cards.filter((r) => allDepts || inFive(str(col(r, "department_code")).toUpperCase())).map((r) => str(r.id));
  for (const ids of chunks(checked, 500)) for (const id of await loadIssuedCards(db, orgId, ids)) issued.add(id);
  const onDelivery = new Set(delivering.map((r) => str(col(r, "production_order_id"))));
  const fromStock = new Map(stock.map((r) => [str(col(r, "job_card_id")), {
    id: str(col(r, "use_id")), spareId: str(col(r, "spare_id")), wipCode: str(col(r, "wip_code")), qty: num(r.qty),
    soId: str(col(r, "sales_order_id")), soNo: str(col(r, "sales_order_no")),
  }]));
  for (const r of pos) {
    const id = str(r.id);
    const poNo = str(col(r, "po_no"));
    const status = str(r.status);
    const docStatus = str(col(r, "doc_status"));
    const service = col(r, "doc_service");
    const isSo = !!str(col(r, "sales_order_id"));
    const open = ["PENDING", "IN_PROGRESS", "ON_HOLD"].includes(status) && docStatus !== "CANCELLED";
    out.set(id, {
      id, poNo, customer: str(col(r, "customer_name")), row: r, cards: cardsOf.get(id) ?? [], fromStock, issued,
      docId: str(col(r, isSo ? "sales_order_id" : "consignment_order_id")),
      docNo: str(col(r, isSo ? "company_so_id" : "company_co_id")) || str(col(r, "sales_order_no")) || poNo,
      docType: isSo ? "sales-orders" : "consignment-orders",
      // Whichever date comes first: nobody may be made late by a swap.
      delivery: [str(col(r, "doc_due")), str(col(r, "doc_expected"))].map((d) => d.slice(0, 10)).filter(Boolean).sort()[0]
        ?? str(col(r, "target_end_date")).slice(0, 10),
      closed: extras.has(id) ? "An extra piece made for stock, not for an order"
        : dead.has(id) ? "Finished dead stock"
        : !open ? `${poNo} is not open`
        : service === true || num(service) === 1 || str(r.repairScope ?? r.repairscope ?? r.repair_scope) ? "A service or repair order"
        : "",
      held: status === "ON_HOLD" || docStatus === "ON_HOLD",
      onDelivery: onDelivery.has(id),
    });
  }
  return out;
}

async function openBook(db: D1Database, orgId: string, poIds: string[], allDepts = false): Promise<Book> {
  const orders = await loadOrders(db, orgId, poIds, allDepts);
  const productCodes = uniq([...orders.values()].map((o) => str(col(o.row, "product_code"))));
  const [catalog, config, models] = await Promise.all([
    loadSpareCatalog(db, orgId, { productCodes }), loadSpareVariantConfig(db), loadProductModels(db, orgId),
  ]);
  return { orders, catalog, config, models };
}

const cardsById = async (db: D1Database, ids: string[]): Promise<Map<string, string>> => {
  const res = ids.length === 0 ? [] : (
    await db.prepare(`SELECT id, production_order_id FROM job_cards WHERE id IN (${marks(ids)})`).bind(...ids).all<Row>()
  ).results ?? [];
  return new Map(res.map((r) => [str(r.id), str(col(r, "production_order_id"))]));
};

const partOf = (o: Order, card: Card) => o.cards.filter((c) => c.wipKey === card.wipKey);
/** The piece's step and the finished-under-it steps, in step order. */
const pieceCards = (o: Order, card: Card): Card[] => cardsCoveredBy(card, partOf(o, card)).sort((a, b) => a.sequence - b.sequence);
const modelOf = (b: Book, o: Order): string => b.models.get(str(col(o.row, "product_code"))) ?? str(col(o.row, "product_code"));
const wantOf = (b: Book, o: Order, card: Card) => {
  const part = partFromWipKey(card.wipKey, modelOf(b, o));
  return part && orderPartOf(o.row, part, modelOf(b, o), card.departmentCode);
};
const specOf = (b: Book, o: Order, card: Card): SpareSpec | null => specOfCard(b.catalog, b.config, o.row, card);
const fits = (b: Book, fromOrder: Order, from: Card, toOrder: Order, to: Card): boolean => {
  const spec = specOf(b, fromOrder, from);
  const want = wantOf(b, toOrder, to);
  return !!spec && !!want && !!spareFits(spec, want);
};

/** The later steps that were started, furthest first. */
function laterSteps(o: Order, card: Card): Card[] {
  const part = partOf(o, card);
  const above = part.filter((c) => c.id !== card.id && isWipActive(c.status) && cardsCoveredBy(c, part).some((x) => x.id === card.id));
  const next = wipDownstreamCards(card, o.cards).filter((c) => isWipActive(c.status)).map((c) => o.cards.find((x) => x.id === c.id)!);
  return [...new Set([...above, ...next])].sort((a, b) => b.sequence - a.sequence);
}

/** What rules out a piece on either side: its steps must be plain ones. */
function stepProblem(o: Order, card: Card): string {
  const steps = pieceCards(o, card);
  if (steps.some((c) => !inFive(c.departmentCode))) return "Its earlier steps include fabric work";
  const odd = steps.find((c) => c.status !== "WAITING" && !isWipDone(c.status));
  if (odd) return `${odd.deptName} is being worked on now`;
  if (steps.some((c) => o.fromStock.has(c.id))) return "This piece came from dead stock. Undo its completion instead";
  if (steps.some((c) => o.issued.has(c.id))) return "Given to an outsource worker";
  return "";
}

/** Why this finished piece cannot leave its order, "" when it can. */
function finishedProblem(o: Order, card: Card): string {
  if (!isWipDone(card.status)) return "Not finished";
  if (!inFive(card.departmentCode)) return `Only ${PIECE_DEPTS.map(spareDeptName).join(", ")}`;
  if (o.closed) return o.closed;
  const later = laterSteps(o, card);
  if (later.length > 0) {
    const last = later.find((c) => isWipDone(c.status) && inFive(c.departmentCode));
    return `${later[0].deptName} has already used this piece. ${last && last === later[0] ? `Pick the ${last.deptName} piece` : `Undo ${later[0].deptName} first`}`;
  }
  if (!poWipStanding(o.row as never as { id: string }, o.cards).some((s) => s.card.id === card.id)) return "No longer in WIP";
  return stepProblem(o, card);
}
/** Every step that goes back when this piece is taken out: its own and the
 *  earlier ones, plus the Fabric Cutting that was finished together with it. */
function outCards(o: Order, card: Card): Card[] | "SHARED" {
  const under = pieceCards(o, card).filter((c) => isWipDone(c.status));
  const uses = new Set(under.flatMap((c) => o.fromStock.get(c.id)?.id ?? []));
  const set = new Set([...under, ...o.cards.filter((c) => uses.has(o.fromStock.get(c.id)?.id ?? ""))]);
  if (![...set].some((c) => c.departmentCode === "FAB_CUT") && under.some((c) => c.departmentCode === "FAB_SEW")) {
    const cuts = o.cards.filter((c) => c.departmentCode === "FAB_CUT");
    const sews = o.cards.filter((c) => c.departmentCode === "FAB_SEW");
    if (cuts.length !== 1 || sews.length !== 1 || num(o.row.set_orders) > 1) return "SHARED";
    if (isWipDone(cuts[0].status)) set.add(cuts[0]);
  }
  return [...set].sort((a, b) => a.sequence - b.sequence);
}
/** Why this finished piece cannot be taken out of stock, "" when it can. */
function outProblem(o: Order, card: Card): string {
  if (!isWipDone(card.status)) return "Not finished";
  if (o.closed) return o.closed;
  const later = laterSteps(o, card);
  if (later.length > 0) return finishedProblem(o, card) || `${later[0].deptName} has already used this piece. Undo ${later[0].deptName} first`;
  if (!poWipStanding(o.row as never as { id: string }, o.cards).some((s) => s.card.id === card.id)) return "No longer in WIP";
  const cards = outCards(o, card);
  if (cards === "SHARED") return "Its Fabric Cutting is shared with other parts. Undo the completion on the order instead";
  const busy = pieceCards(o, card).find((c) => c.status !== "WAITING" && !isWipDone(c.status));
  if (busy) return `${busy.deptName} is being worked on now`;
  return cards.some((c) => o.issued.has(c.id)) ? "Given to an outsource worker" : "";
}
function donorProblem(o: Order, card: Card): string {
  const p = finishedProblem(o, card);
  if (p) return p;
  if (o.onDelivery) return "On a delivery order";
  if (o.delivery && o.delivery <= lastKeptDay()) {
    return o.delivery < todayYmdMY() ? `Late, was due on ${day(o.delivery)}` : `Delivers on ${day(o.delivery)}`;
  }
  return "";
}
function receiverProblem(o: Order, card: Card): string {
  if (isWipDone(card.status)) return "Already finished";
  if (card.status !== "WAITING") return `${card.deptName} is being worked on now`;
  if (!inFive(card.departmentCode)) return `Only ${PIECE_DEPTS.map(spareDeptName).join(", ")}`;
  if (o.closed) return o.closed;
  if (o.held) return `${o.poNo} is on hold`;
  const later = laterSteps(o, card);
  if (later.length > 0) return `${later[0].deptName} has started already`;
  return stepProblem(o, card);
}

type Step = { from: Card; to: Card };
type Match = { problem: string; steps: Step[] };
/** The steps that change places, or why these two pieces cannot. */
function match(b: Book, a: Order, from: Card, z: Order, to: Card): Match {
  const no = (problem: string): Match => ({ problem, steps: [] });
  if (a.id === z.id) return no("Both pieces are on the same order");
  if (from.departmentCode !== to.departmentCode) return no("Not the same department");
  if (!fits(b, a, from, z, to)) return no("Not the same kind of piece");
  const mine = pieceCards(a, from);
  const other = pieceCards(z, to);
  const steps = mine.flatMap((x) => {
    const y = other.filter((c) => c.departmentCode === x.departmentCode);
    return y.length === 1 ? [{ from: x, to: y[0] }] : [];
  });
  if (steps.length !== mine.length || mine.length !== other.length || new Set(steps.map((s) => s.to.id)).size !== other.length) {
    return no("The two are not made in the same steps");
  }
  const qty = (o: Order, c: Card) => wipCardQty(c, { id: o.id, quantity: num(o.row.quantity) });
  if (steps.some((s) => qty(a, s.from) !== qty(z, s.to))) return no("Not the same quantity");
  // A step the receiving order had finished goes back the other way.
  const back = steps.find((s) => isWipDone(s.to.status) && !fits(b, z, s.to, a, s.from));
  if (back) return no(`The ${back.to.deptName} piece already made for ${z.poNo} does not fit ${a.poNo}`);
  // The step lock holds after the swap too: a piece finished ahead of its
  // earlier steps (an unlock) does not carry that over to the other order.
  for (const [o, now] of [
    [z, new Map(steps.map((s) => [s.to.id, s.from.status]))],
    [a, new Map(steps.map((s) => [s.from.id, s.to.status]))],
  ] as const) {
    const cards = o.cards.map((c) => ({ ...c, status: now.get(c.id) ?? c.status }));
    const open = cards.filter((c) => now.has(c.id) && isWipDone(c.status)).flatMap((c) => enforcedSequenceBlockers(c, cards))[0];
    if (open) return no(`${spareDeptName(open.departmentCode) || open.departmentCode} under this piece is not finished`);
  }
  return { problem: "", steps };
}

const describe = (b: Book, o: Order, c: Card, reason: string) => ({
  jobCardId: c.id, poNo: o.poNo, orderNo: o.docNo, customer: o.customer, deliveryDate: o.delivery || null,
  dept: c.departmentCode, deptName: c.deptName, wipCode: c.wipLabel, partName: partFromWipKey(c.wipKey, modelOf(b, o))?.partName ?? "",
  qty: wipCardQty(c, { id: o.id, quantity: num(o.row.quantity) }), reason,
});
const finished = (b: Book, o: Order, c: Card, reason: string): FinishedPiece => ({
  ...describe(b, o, c, reason),
  madeOn: str(col(c.row, "completed_date")).slice(0, 10) || null,
  madeBy: o.fromStock.has(c.id) ? "Dead stock" : [str(col(c.row, "pic1_name")), str(col(c.row, "pic2_name"))].filter(Boolean).join(" / "),
});

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
/** Finished cards that may still stand: nothing past the five departments has
 *  taken the part. The exact answer comes from the cards themselves. */
async function finishedCards(db: D1Database, orgId: string, where: string, binds: unknown[], depts = PIECE_DEPTS): Promise<Row[]> {
  const res = await db
    .prepare(
      `SELECT jc.id AS card_id, jc.wip_key AS card_wip_key, jc.wip_type AS card_wip_type, jc.department_code AS card_dept, po.*
         FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id
        WHERE po.org_id = ? AND jc.status IN ('COMPLETED', 'TRANSFERRED') AND po.status IN ('PENDING', 'IN_PROGRESS', 'ON_HOLD')
          AND jc.department_code IN (${marks(depts)}) AND ${where}
          AND NOT EXISTS (SELECT 1 FROM job_cards up WHERE up.production_order_id = jc.production_order_id AND up.wip_key = jc.wip_key
                             AND up.department_code IN ('UPHOLSTERY', 'PACKING') AND up.status IN ('IN_PROGRESS', 'PAUSED', 'COMPLETED', 'TRANSFERRED'))`,
    )
    .bind(orgId, ...depts, ...binds)
    .all<Row>();
  return res.results ?? [];
}

export async function loadSwapCandidates(rawDb: D1Database, orgId: string, toIds: string[]): Promise<SwapCandidates[]> {
  const db = freshReads(rawDb);
  await ensureTables(db);
  const poOf = await cardsById(db, toIds);
  const receivers = await openBook(db, orgId, uniq([...poOf.values()]));
  const wanted = toIds.flatMap((id) => {
    const o = receivers.orders.get(poOf.get(id) ?? "");
    const card = o?.cards.find((c) => c.id === id);
    return o && card ? [{ o, card, want: wantOf(receivers, o, card) }] : [];
  });
  const kinds = uniq(wanted.map((w) => w.card.departmentCode)).filter(inFive);
  const rows = kinds.length === 0 ? [] : await finishedCards(db, orgId, `jc.department_code IN (${marks(kinds)})`, kinds);
  // A quick look at the part first, so only orders that can matter are read.
  const near = rows.filter((r) => wanted.some((w) =>
    w.card.departmentCode === str(col(r, "card_dept")).toUpperCase() && w.card.wipType === str(col(r, "card_wip_type")).toUpperCase()));
  const book = await openBook(db, orgId, uniq([...near.map((r) => str(r.id)), ...wanted.map((w) => w.o.id)]));
  const donors = near.flatMap((r) => {
    const o = book.orders.get(str(r.id));
    const card = o?.cards.find((c) => c.id === str(col(r, "card_id")));
    return o && card ? [{ o, card, spec: specOf(book, o, card) }] : [];
  });
  return wanted.map(({ o, card, want }) => {
    const from = !want ? [] : donors.flatMap((d) => {
      if (d.o.id === o.id || d.card.departmentCode !== card.departmentCode || !d.spec || !spareFits(d.spec, want)) return [];
      if (laterSteps(d.o, d.card).length > 0 || d.o.closed) return [];
      return [finished(book, d.o, d.card, donorProblem(d.o, d.card) || match(book, d.o, d.card, book.orders.get(o.id)!, card).problem)];
    });
    from.sort((x, y) => Number(!!x.reason) - Number(!!y.reason) || (y.deliveryDate ?? "9999").localeCompare(x.deliveryDate ?? "9999") || x.poNo.localeCompare(y.poNo));
    return { to: describe(receivers, o, card, receiverProblem(o, card)), from };
  });
}

/** Finished pieces still standing in WIP, for the Damaged picker. */
export async function listFinishedPieces(
  rawDb: D1Database, orgId: string, p: { dept: string; q: string; page: number; limit: number; scope: ScopeSql },
): Promise<{ data: FinishedPiece[]; total: number }> {
  const db = freshReads(rawDb);
  await ensureTables(db);
  const like = `%${p.q.toLowerCase()}%`;
  const fields = ["po.po_no", "po.customer_name", "po.product_code", "jc.wip_label", "po.company_so_id"];
  const rows = await finishedCards(
    db, orgId,
    `(? = '' OR jc.department_code = ?) AND (? = '' OR ${fields.map((f) => `LOWER(COALESCE(${f}, '')) LIKE ?`).join(" OR ")})` +
      (p.scope.clause ? ` AND ${p.scope.clause}` : ""),
    [p.dept, p.dept, p.q, ...fields.map(() => like), ...p.scope.binds],
  );
  const book = await openBook(db, orgId, uniq(rows.map((r) => str(r.id))));
  const list = rows.flatMap((r) => {
    const o = book.orders.get(str(r.id));
    const card = o?.cards.find((c) => c.id === str(col(r, "card_id")));
    if (!o || !card || o.closed || laterSteps(o, card).length > 0) return [];
    return [finished(book, o, card, outProblem(o, card))];
  });
  list.sort((a, b) => (b.madeOn ?? "").localeCompare(a.madeOn ?? "") || a.poNo.localeCompare(b.poNo) || a.wipCode.localeCompare(b.wipCode));
  return { data: list.slice((p.page - 1) * p.limit, p.page * p.limit), total: list.length };
}

/** The orders that hold the pieces of each OUT line the stock without an order
 *  is too short for. An IN gives to the earliest delivery first, so an OUT takes
 *  from the latest first; pieces under the line's own code go before shared ones.
 *  `picked` is that choice, `orders` everything that could be chosen. A piece
 *  with the line's code and another special order is listed last and only a
 *  person picks it: a note typed on the order ("OTHER: …") cannot be chosen as
 *  the line's special at all (BUG-2026-12-24-905). */
export async function loadOutOrders(rawDb: D1Database, orgId: string, short: ShortLine[], taken: string[]): Promise<OutOrders[]> {
  const db = freshReads(rawDb);
  await ensureTables(db);
  const depts = uniq(short.map((s) => s.spec.deptCode));
  if (depts.length === 0) return [];
  const types = uniq(short.map((s) => s.spec.wipType));
  const rows = await finishedCards(db, orgId, `jc.wip_type IN (${marks(types)})`, types, depts);
  const book = await openBook(db, orgId, uniq(rows.map((r) => str(r.id))), true);
  const pieces = rows.flatMap((r) => {
    const o = book.orders.get(str(r.id));
    const card = o?.cards.find((c) => c.id === str(col(r, "card_id")));
    return o && card && laterSteps(o, card).length === 0 ? [{ o, card, spec: specOf(book, o, card), want: wantOf(book, o, card) }] : [];
  });
  const used = new Set(taken);
  return short.map(({ line, spec, have, need }) => {
    const key = spareKey(spec);
    const orders = pieces.flatMap(({ o, card, spec: own, want }) => {
      if (card.departmentCode !== spec.deptCode) return [];
      const same = (own && spareKey(own) === key) || (want && spareFits(spec, want));
      if (!same && card.wipLabel !== spec.wipCode) return [];
      const reason = taken.includes(card.id) ? "Already on another line" : outProblem(o, card);
      const piece = finished(book, o, card, reason);
      if (!same) {
        // What is left of a set goes to dead stock under the line's special, which is not this piece's.
        const whole = reason || (piece.qty > need ? `Take all ${piece.qty} together` : "");
        return [{ piece: { ...piece, reason: whole, otherSpecial: str(col(o.row, "special_order")) || "No special order" }, other: true, shared: true }];
      }
      return [{ piece, other: false, shared: card.wipLabel !== spec.wipCode && o.fromStock.get(card.id)?.wipCode !== spec.wipCode }];
    });
    orders.sort((x, y) => Number(x.other) - Number(y.other) || Number(!!x.piece.reason) - Number(!!y.piece.reason) || Number(x.shared) - Number(y.shared) ||
      (y.piece.deliveryDate ?? "9999").localeCompare(x.piece.deliveryDate ?? "9999") || y.piece.poNo.localeCompare(x.piece.poNo));
    const picked: string[] = [];
    let left = need;
    for (const { piece, other } of orders) {
      if (left <= 0) break;
      if (other || piece.reason || used.has(piece.jobCardId)) continue;
      picked.push(piece.jobCardId);
      used.add(piece.jobCardId);
      left -= piece.qty;
    }
    return { line, wipCode: spec.wipCode, have, need, orders: orders.map((x) => x.piece), picked };
  });
}

// ---------------------------------------------------------------------------
// Statements both share. `db` is the handle whose batch runs them.
// ---------------------------------------------------------------------------
const FACTS = ["completed_date", "completed_at", "pic1_id", "pic1_name", "pic2_id", "pic2_name"] as const;

/** Hold the cards of these orders, then stop if one is not as it was read. */
function holdCards(db: D1Database, orders: Order[]): D1PreparedStatement[] {
  const cards = orders.flatMap((o) => o.cards).sort((a, b) => (a.id < b.id ? -1 : 1));
  return [
    ...chunks(cards, 500).map((l) =>
      db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${marks(l)})`).bind(...l.map((c) => c.id))),
    ...chunks(cards, 100).map((l) =>
      abortIf(
        db,
        `(SELECT COUNT(*) FROM job_cards WHERE ${l.map(() =>
          "(id = ? AND status = ? AND COALESCE(completed_date, '') = ? AND COALESCE(pic1_id, '') = ? AND COALESCE(pic2_id, '') = ?)").join(" OR ")}) <> ${l.length}`,
        l.flatMap((c) => [c.id, c.status, str(col(c.row, "completed_date")), str(col(c.row, "pic1_id")), str(col(c.row, "pic2_id"))]),
      )),
    abortIf(
      db,
      `EXISTS (SELECT 1 FROM production_orders WHERE id IN (${marks(orders)}) AND status NOT IN ('PENDING', 'IN_PROGRESS', 'ON_HOLD'))`,
      orders.map((o) => o.id),
    ),
  ];
}

/** Without this row the next completion looks like a replay of the last one and
 *  its WIP is not booked (applyWipInventoryChange). */
const logMove = (db: D1Database, orgId: string, cardId: string, from: string, to: string, source: string): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO wip_cascade_log (org_id, job_card_id, from_status, to_status, source, attempt)
       SELECT ?, ?, ?, ?, ?, (SELECT COUNT(*) FROM wip_cascade_log p WHERE p.org_id = ? AND p.job_card_id = ? AND p.from_status = ? AND p.to_status = ?)`,
    )
    .bind(orgId, cardId, from, to, source, orgId, cardId, from, to);

const clearPics = (db: D1Database, cardIds: string[]): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE piece_pics SET pic1_id = NULL, pic1_name = NULL, pic2_id = NULL, pic2_name = NULL, completed_at = NULL,
              last_scan_at = NULL, bound_sticker_key = NULL WHERE job_card_id IN (${marks(cardIds)})`,
    )
    .bind(...cardIds);

/** What the orders hold in WIP once `status` applies, minus what they hold now. */
function wipChanges(orders: Order[], status: Map<string, string>) {
  const out = new Map<string, { code: string; type: string; dept: string; product: string; delta: number }>();
  const add = (o: Order, cards: Card[], sign: number) => {
    for (const s of poWipStanding({
      id: o.id, quantity: num(o.row.quantity), itemCategory: str(col(o.row, "item_category")), specialOrder: str(col(o.row, "special_order")),
    }, cards)) {
      const e = out.get(s.label) ?? {
        code: s.label, type: str(s.card.wipType), dept: str(s.card.departmentCode), product: str(col(o.row, "product_code")), delta: 0,
      };
      e.delta += sign * s.qty;
      out.set(s.label, e);
    }
  };
  for (const o of orders) {
    add(o, o.cards, -1);
    add(o, o.cards.map((c) => ({ ...c, status: status.get(c.id) ?? c.status })), 1);
  }
  return out;
}

const alone = (o: Order, c: Card): boolean =>
  o.cards.filter((x) => x.wipKey === c.wipKey && x.departmentCode === c.departmentCode).length === 1;

export const isPieceMoved = (e: unknown): boolean => /not[ -]null|unique|duplicate|foreign key|deadlock/i.test(e instanceof Error ? e.message : String(e));
export const PIECE_MOVED = "Somebody just changed one of these pieces. Nothing was saved. Reload and try again.";

// ---------------------------------------------------------------------------
// Swap
// ---------------------------------------------------------------------------
export type SwapOutcome =
  | {
      ok: true; replayed: boolean; result: SwapResult;
      /** For the audit log and the refresh afterwards. */
      moves: { from: Order; to: Order; wipCode: string; qty: number }[];
    }
  | { ok: false; status: 400 | 409; error: string; errors: OrderPieceError[] };

type Place = { orderId: string; orderNo: string; cardId: string; poId: string; cards: Set<string> };

export async function swapPieces(
  rawDb: D1Database, input: { orgId: string; actor: SpareActor; requestId: unknown; pairs: unknown },
): Promise<SwapOutcome> {
  const db = freshReads(rawDb);
  const { orgId, actor } = input;
  const bad = (error: string, errors: OrderPieceError[] = [], status: 400 | 409 = 400): SwapOutcome => ({ ok: false, status, error, errors });
  const requestId = str(input.requestId).trim();
  if (!requestId || requestId.length > 100) return bad("requestId is required.");
  if (!Array.isArray(input.pairs) || input.pairs.length === 0) return bad("Pick at least one piece.");
  if (input.pairs.length > MAX_PAIRS) return bad(`Swap at most ${MAX_PAIRS} pieces at once.`);
  const pairs = input.pairs.map((p) => ({ toJobCardId: str(p?.toJobCardId), fromJobCardId: str(p?.fromJobCardId) }));
  await ensureTables(db);

  const key = `swap:${requestId}`;
  const payload = JSON.stringify(pairs);
  const replay = async (): Promise<SwapOutcome | null> => {
    const seen = await db.prepare("SELECT payload, result_json FROM work_order_scans WHERE org_id = ? AND request_id = ?").bind(orgId, key).first<Row>();
    if (!seen) return null;
    if (str(seen.payload) !== payload) return bad("This swap was changed after it had already been saved. Reload the page.", [], 409);
    return { ok: true, replayed: true, result: JSON.parse(str(col(seen, "result_json"))) as SwapResult, moves: [] };
  };
  const before = await replay();
  if (before) return before;

  // --- every line is checked before anything is written ----------------------
  const poOf = await cardsById(db, uniq(pairs.flatMap((p) => [p.toJobCardId, p.fromJobCardId])));
  const book = await openBook(db, orgId, uniq([...poOf.values()]));
  const find = (id: string) => {
    const o = book.orders.get(poOf.get(id) ?? "");
    const card = o?.cards.find((c) => c.id === id);
    return o && card ? { o, card } : null;
  };
  const errors: OrderPieceError[] = [];
  const used = new Set<string>();
  const plans: { a: Order; z: Order; from: Card; to: Card; steps: Step[]; line: number }[] = [];
  pairs.forEach((p, i) => {
    const err = (field: string, message: string) => { errors.push({ line: i + 1, field, message }); };
    const from = find(p.fromJobCardId);
    const to = find(p.toJobCardId);
    if (!from) return err("fromJobCardId", "This piece no longer exists. Reload the page.");
    if (!to) return err("toJobCardId", "This piece no longer exists. Reload the page.");
    const gives = donorProblem(from.o, from.card);
    if (gives) return err("fromJobCardId", `${from.o.poNo}: ${gives}.`);
    const takes = receiverProblem(to.o, to.card);
    if (takes) return err("toJobCardId", `${to.o.poNo}: ${takes}.`);
    const m = match(book, from.o, from.card, to.o, to.card);
    if (m.problem) return err("fromJobCardId", `${from.o.poNo} to ${to.o.poNo}: ${m.problem}.`);
    const ids = m.steps.flatMap((s) => [s.from.id, s.to.id]);
    if (ids.some((id) => used.has(id))) return err("fromJobCardId", "This piece is used on another line.");
    ids.forEach((id) => used.add(id));
    plans.push({ a: from.o, z: to.o, from: from.card, to: to.card, steps: m.steps, line: i + 1 });
  });

  // --- the production orders (PRD) the cards are on ----------------------------
  const ids = [...used].sort();
  const placeRows = ids.length === 0 ? [] : (
    await db
      .prepare(
        `SELECT w.work_order_id, w.job_card_id, w.production_order_id, w.active, o.order_no, o.cancelled_at,
                CASE WHEN w.claimed_at > ? AND EXISTS (SELECT 1 FROM work_order_scans s WHERE s.request_id = w.claim_id AND s.result_json IS NULL)
                     THEN 1 ELSE 0 END AS reporting
           FROM work_order_cards w JOIN work_orders o ON o.id = w.work_order_id
          WHERE w.work_order_id IN (SELECT x.work_order_id FROM work_order_cards x WHERE x.job_card_id IN (${marks(ids)}))
            AND w.job_card_id IN (${marks(ids)})`,
      )
      .bind(new Date(Date.now() - REPORT_MS).toISOString(), ...ids, ...ids)
      .all<Row>()
  ).results ?? [];
  const listed = new Map<string, Set<string>>();
  for (const r of placeRows) {
    const o = str(col(r, "work_order_id"));
    listed.set(o, (listed.get(o) ?? new Set()).add(str(col(r, "job_card_id"))));
  }
  const place = new Map<string, Place>();
  const reporting = new Set<string>();
  for (const r of placeRows.filter((x) => num(x.active) === 1)) {
    const orderId = str(col(r, "work_order_id"));
    const cardId = str(col(r, "job_card_id"));
    place.set(cardId, { orderId, orderNo: str(col(r, "order_no")), cardId, poId: str(col(r, "production_order_id")), cards: listed.get(orderId)! });
    if (num(r.reporting) === 1) reporting.add(cardId);
  }
  /** Card → the card that takes its place on its production order. */
  const newPlace: { place: Place; card: Card }[] = [];
  for (const p of plans) {
    const err = (message: string) => errors.push({ line: p.line, field: "toJobCardId", message });
    for (const s of p.steps) {
      const x = place.get(s.from.id);
      const y = place.get(s.to.id);
      if (reporting.has(s.from.id) || reporting.has(s.to.id)) { err("This piece is being reported on a phone right now. Wait a moment, then try again."); break; }
      if (x && y && x.orderId === y.orderId) continue; // both stay: one is done, one is not, as before
      const clash = [[x, s.to, s.from] as const, [y, s.from, s.to] as const].find(([at, comes, was]) =>
        at && (at.cards.has(comes.id) || (!isWipDone(was === s.to ? s.to.status : s.from.status) && comes.wipLabel !== was.wipLabel)));
      if (clash) {
        err(`${s.to.deptName} of ${p.z.poNo} is on production order ${(clash[0] as Place).orderNo}, and the piece of ${p.a.poNo} cannot take its place there. Take it off that production order first.`);
        break;
      }
      if (x) newPlace.push({ place: x, card: s.to });
      if (y) newPlace.push({ place: y, card: s.from });
    }
  }
  if (errors.length > 0) {
    const n = new Set(errors.map((e) => e.line)).size;
    return bad(`${n} line${n === 1 ? "" : "s"} cannot be swapped. Nothing was saved.`, errors, 409);
  }

  // --- one transaction -----------------------------------------------------------
  const nowIso = new Date().toISOString();
  const steps = plans.flatMap((p) => p.steps.map((s) => ({ ...s, a: p.a, z: p.z })));
  const orders = [...new Set(plans.flatMap((p) => [p.a, p.z]))];
  const status = new Map(steps.flatMap((s) => [[s.from.id, s.to.status], [s.to.id, s.from.status]] as [string, string][]));
  const result: SwapResult = {
    swapped: plans.map((p) => ({
      toJobCardId: p.to.id, fromJobCardId: p.from.id, toPoNo: p.z.poNo, fromPoNo: p.a.poNo, wipCode: p.from.wipLabel,
      qty: wipCardQty(p.from, { id: p.a.id, quantity: num(p.a.row.quantity) }),
      productionOrderNo: place.get(p.to.id)?.orderNo ?? null,
    })),
  };
  const pics = (
    await db.prepare(`SELECT * FROM piece_pics WHERE job_card_id IN (${marks(ids)}) ORDER BY piece_no`).bind(...ids).all<Row>()
  ).results ?? [];
  const picsOf = (id: string) => pics.filter((r) => str(col(r, "job_card_id")) === id);
  const now = (c: Card) => ({ at: col(c.row, "distributed_at") ?? null, by: col(c.row, "distributed_by") ?? null });

  /** `to` gets what is recorded on `from`. */
  const take = (to: Card, from: Card, other: Order): D1PreparedStatement[] => {
    const done = isWipDone(from.status);
    const r = (k: string) => (done ? col(from.row, k) ?? null : null);
    // A finished card keeps the minutes of the piece that was really made, so
    // the worker's output stays what it was.
    const minutes = done ? from.row : to.row;
    const x = place.get(from.id);
    const y = place.get(to.id);
    const stays = !!x && !!y && x.orderId === y.orderId;
    // Unsent, unless it took the place of a card on a production order.
    const sent = stays ? now(to) : done || x ? now(from) : { at: null, by: null };
    const mine = picsOf(to.id);
    return [
      db
        .prepare(
          `UPDATE job_cards SET status = ?, ${FACTS.map((f) => `${f} = ?`).join(", ")}, actual_minutes = ?, est_minutes = ?,
                  production_time_minutes = ?, overdue = ?, distributed_at = ?, distributed_by = ?, updated_at = ? WHERE id = ?`,
        )
        .bind(
          from.status, ...FACTS.map(r), r("actual_minutes"), num(col(minutes, "est_minutes")), num(col(minutes, "production_time_minutes")),
          done ? "COMPLETED" : "PENDING", sent.at, sent.by, nowIso, to.id,
        ),
      ...(mine.length > 0 ? [clearPics(db, [to.id])] : []),
      ...picsOf(from.id).map((p) => {
        // The sticker belongs to the other order's paper.
        const vals = ["pic1_id", "pic1_name", "pic2_id", "pic2_name", "completed_at", "last_scan_at"].map((k) => col(p, k) ?? null);
        const no = num(col(p, "piece_no"));
        return mine.some((m) => num(col(m, "piece_no")) === no)
          ? db.prepare(`UPDATE piece_pics SET pic1_id = ?, pic1_name = ?, pic2_id = ?, pic2_name = ?, completed_at = ?, last_scan_at = ? WHERE job_card_id = ? AND piece_no = ?`).bind(...vals, to.id, no)
          : db.prepare(`INSERT INTO piece_pics (pic1_id, pic1_name, pic2_id, pic2_name, completed_at, last_scan_at, job_card_id, piece_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...vals, to.id, no);
      }),
      ...(from.status === to.status ? [] : [
        logMove(db, orgId, to.id, to.status, from.status, "SWAP"),
        buildJobCardEventStatement(db, {
          jobCardId: to.id, productionOrderId: to.productionOrderId, eventType: "STATUS_CHANGED", source: "ui",
          actorUserId: actor.id, actorName: actor.name,
          payload: { from: to.status, to: from.status, reason: "SWAP", withOrder: other.poNo, withJobCard: from.id, madeOn: col(from.row, "completed_date") ?? col(to.row, "completed_date") ?? null },
        }),
      ]),
    ];
  };

  const ledgerPairs = steps.flatMap((s) => [
    { was: s.from.id, card: s.to.id, po: s.z.id }, { was: s.to.id, card: s.from.id, po: s.a.id },
  ]);
  const whens = (pick: (p: (typeof ledgerPairs)[number]) => string) => ({
    sql: ledgerPairs.map(() => "WHEN ? THEN ?").join(" "), binds: ledgerPairs.flatMap((p) => [p.was, pick(p)]),
  });
  const toCardId = whens((p) => p.card);
  const toPo = whens((p) => p.po);
  const material = await moveMaterial(db, requestId, steps, nowIso);
  const placed = newPlace.map((n) => n.place.cardId);

  const statements: D1PreparedStatement[] = [
    db
      .prepare("INSERT INTO work_order_scans (org_id, request_id, payload, result_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(orgId, key, payload, JSON.stringify(result), nowIso),
    ...holdCards(db, orders),
    // A production order opened, or a phone count begun, since the check.
    abortIf(
      db,
      `(SELECT COUNT(*) FROM work_order_cards WHERE active = 1 AND job_card_id IN (${marks(ids)})) <> ${place.size}
         OR EXISTS (SELECT 1 FROM work_order_cards w JOIN work_order_scans s ON s.request_id = w.claim_id
                     WHERE w.active = 1 AND w.job_card_id IN (${marks(ids)}) AND s.result_json IS NULL AND w.claimed_at > ?)`,
      [...ids, ...ids, new Date(Date.now() - REPORT_MS).toISOString()],
    ),
    abortIf(
      db,
      `EXISTS (SELECT 1 FROM delivery_order_items i JOIN delivery_orders d ON d.id = i.delivery_order_id
                WHERE d.status <> 'CANCELLED' AND i.production_order_id IN (${marks(plans)}))`,
      plans.map((p) => p.a.id),
    ),
    ...steps.flatMap((s) => [...take(s.to, s.from, s.a), ...take(s.from, s.to, s.z)]),
    // Labour follows the piece: the same rows, on the other card.
    db
      .prepare(
        `UPDATE cost_ledger SET ref_id = CASE ref_id ${toCardId.sql} ELSE ref_id END, item_id = CASE ref_id ${toPo.sql} ELSE item_id END
          WHERE type = 'LABOR_POSTED' AND ref_type = 'JOB_CARD' AND ref_id IN (${marks(ids)})`,
      )
      .bind(...toCardId.binds, ...toPo.binds, ...ids),
    // Through a name nobody has: job_card_id is the key of this table.
    db.prepare(`UPDATE labor_post_marks SET job_card_id = 'swap>' || job_card_id WHERE job_card_id IN (${marks(ids)})`).bind(...ids),
    ...ledgerPairs.map((p) => db.prepare("UPDATE labor_post_marks SET job_card_id = ? WHERE job_card_id = ?").bind(p.card, `swap>${p.was}`)),
    ...material,
    ...[...wipChanges(orders, status).values()].filter((w) => w.delta !== 0).map((w) => wipDelta(db, orgId, w, w.delta)),
    ...(placed.length === 0 ? [] : [
      db.prepare(`UPDATE work_order_cards SET active = 0 WHERE active = 1 AND job_card_id IN (${marks(placed)})`).bind(...placed),
      ...newPlace.map(({ place: w, card }) =>
        db
          .prepare("UPDATE work_order_cards SET job_card_id = ?, production_order_id = ?, active = 1 WHERE work_order_id = ? AND job_card_id = ?")
          .bind(card.id, card.productionOrderId, w.orderId, w.cardId)),
    ]),
  ];
  // Before the save: a side whose pieces are cleared no longer names its people.
  const people = await workersOnCards(db, ids);
  try {
    await db.batch(statements);
    await bumpWorkers(db, people);
  } catch (e) {
    const done = await replay();
    if (done) return done;
    if (isPieceMoved(e)) return bad(PIECE_MOVED, [], 409);
    throw e;
  }
  return { ok: true, replayed: false, result, moves: plans.map((p, i) => ({ from: p.a, to: p.z, wipCode: p.from.wipLabel, qty: result.swapped[i].qty })) };
}

/** The material mark goes with the piece, so the receiving order does not take
 *  material for it and the giving order does when it makes its piece again. The
 *  issue rows go too when they can be told apart. Where an order was issued as
 *  a whole in the old way nothing moves: both orders then still take exactly
 *  one piece's material each. */
async function moveMaterial(
  db: D1Database, requestId: string, steps: (Step & { a: Order; z: Order })[], nowIso: string,
): Promise<D1PreparedStatement[]> {
  const state = await loadConsumeState(db, uniq(steps.flatMap((s) => [s.a.id, s.z.id])));
  const has = (o: Order, c: Card) => !!state.get(o.id)?.consumed.has(sliceKey(c.wipKey, c.departmentCode));
  const move = steps.filter((s) =>
    isWipDone(s.from.status) && !state.get(s.a.id)?.legacyConsumed && !state.get(s.z.id)?.legacyConsumed &&
    has(s.a, s.from) && !has(s.z, s.to) && alone(s.a, s.from) && alone(s.z, s.to));
  if (move.length === 0) return [];
  const givers = [...new Set(move.map((s) => s.a))];
  const [lines, issues] = await Promise.all([
    Promise.all(givers.map(async (o) => [o.id, await computeRequiredLines(db, o.row as unknown as ProductionOrderRow)] as const)),
    db
      .prepare(`SELECT * FROM cost_ledger WHERE type = 'RM_ISSUE' AND ref_type = 'PRODUCTION_ORDER' AND ref_id IN (${marks(givers)}) ORDER BY date, id`)
      .bind(...givers.map((o) => o.id))
      .all<Row>(),
  ]);
  const linesOf = new Map<string, RequiredLine[]>(lines);
  const taken = new Set<string>();
  return move.flatMap((s) => {
    const rows = (linesOf.get(s.a.id) ?? [])
      .filter((l) => l.rm && l.wipKey === s.from.wipKey && l.consumeDept === s.from.departmentCode)
      .flatMap((l) => {
        const own = (issues.results ?? []).filter((r) =>
          str(col(r, "ref_id")) === s.a.id && str(col(r, "item_id")) === l.rm!.id && str(r.notes).includes(`(${l.name})`) && !taken.has(str(r.id)));
        const run = runOf(own, l.required);
        run.forEach((id) => taken.add(id));
        return run;
      });
    return [
      db
        .prepare("UPDATE rm_consume_marks SET po_id = ?, wip_key = ?, job_card_id = ? WHERE po_id = ? AND wip_key = ? AND dept_code = ?")
        .bind(s.z.id, s.to.wipKey, s.to.id, s.a.id, s.from.wipKey, s.from.departmentCode),
      tombstone(db, s.a.id, `swapped:${requestId}:${s.from.wipKey}`, s.from, nowIso),
      ...(rows.length === 0 ? [] : [
        db
          .prepare(`UPDATE cost_ledger SET ref_id = ?, notes = COALESCE(notes, '') || ? WHERE id IN (${marks(rows)})`)
          .bind(s.z.id, `, moved to ${s.z.poNo} with the piece`, ...rows),
      ]),
    ];
  });
}

/** Rows next to each other that add up to `qty`: one issue of one step. */
function runOf(rows: Row[], qty: number): string[] {
  for (let i = 0; i < rows.length; i++) {
    let sum = 0;
    for (let j = i; j < rows.length && sum < qty; j++) {
      sum += num(rows[j].qty);
      if (Math.abs(sum - qty) < 1e-6) return rows.slice(i, j + 1).map((r) => str(r.id));
    }
  }
  return [];
}

const tombstone = (db: D1Database, poId: string, wipKey: string, card: Card, nowIso: string): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO rm_consume_marks (id, po_id, wip_key, dept_code, job_card_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (po_id, wip_key, dept_code) DO NOTHING`,
    )
    .bind(`rmk-${crypto.randomUUID()}`, poId, wipKey, card.departmentCode, card.id, nowIso);

// ---------------------------------------------------------------------------
// Taking pieces out: damaged, not there at the count, written off
// ---------------------------------------------------------------------------
export type DamagedPlan = {
  pieces: Map<number, DamagedPiece>;
  also: (saved: SpareAdjustmentSaved[]) => D1PreparedStatement[];
  poIds: string[];
  /** Who made the pieces: their minutes go with them (bumpWorkers after the save). */
  people: string[];
  /** What was taken from which order, for its history. */
  taken: { docType: Order["docType"]; docId: string; poNo: string; wipCode: string; qty: number; steps: string[]; fromStock: boolean; line: number }[];
};

/** `rawDb` must be the handle applySpareAdjustments saves with. */
export async function planDamaged(rawDb: D1Database, orgId: string, actor: SpareActor, lines: SpareAdjustmentLine[]): Promise<DamagedPlan> {
  const db = freshReads(rawDb);
  await ensureTables(db);
  const named = lines.map((l, i) => ({ i, id: str(l?.jobCardId) })).filter((x) => x.id);
  const poOf = await cardsById(db, uniq(named.map((x) => x.id)));
  const orders = await loadOrders(db, orgId, uniq([...poOf.values()]), true);
  const pieces = new Map<number, DamagedPiece>();
  const used = new Set<string>();
  const hit: { i: number; o: Order; card: Card; cards: Card[] }[] = [];
  for (const { i, id } of named) {
    const o = orders.get(poOf.get(id) ?? "");
    const card = o?.cards.find((c) => c.id === id);
    if (!o || !card) { pieces.set(i, { error: "This piece no longer exists. Reload the page." }); continue; }
    const problem = outProblem(o, card);
    if (problem) { pieces.set(i, { error: `${o.poNo}: ${problem}.` }); continue; }
    const cards = outCards(o, card) as Card[];
    if (cards.some((c) => used.has(c.id))) { pieces.set(i, { error: "This piece is on another line." }); continue; }
    cards.forEach((c) => used.add(c.id));
    hit.push({ i, o, card, cards });
    pieces.set(i, {
      poNo: o.poNo, cardId: id, qty: wipCardQty(card, { id: o.id, quantity: num(o.row.quantity) }),
      spec: {
        category: "", model: "", productCode: str(col(o.row, "product_code")), productSpecific: false, wipType: card.wipType, partName: "",
        deptCode: card.departmentCode, sizeCode: "", sizeLabel: "", anySize: false, special: "", fabricCode: "",
        divanHeightInches: null, totalHeightInches: null, autoMatch: false, wipCode: card.wipLabel,
      },
    });
  }
  const touched = [...new Set(hit.map((h) => h.o))];
  const state = await loadConsumeState(db, touched.map((o) => o.id));
  // An order issued as a whole in the old way gets a mark per step, so that only
  // the damaged steps take material again.
  const oldWay = new Map(await Promise.all(touched.filter((o) => state.get(o.id)?.legacyConsumed).map(async (o) =>
    [o.id, await computeRequiredLines(db, o.row as unknown as ProductionOrderRow)] as const)));
  const damagedSlices = new Set(hit.flatMap((h) => h.cards.filter((c) => alone(h.o, c)).map((c) => `${h.o.id}|${sliceKey(c.wipKey, c.departmentCode)}`)));

  const also = (saved: SpareAdjustmentSaved[]): D1PreparedStatement[] => {
    if (hit.length === 0) return [];
    const nowIso = new Date().toISOString();
    const why = (i: number) => (lines[i].reason === "DAMAGED" ? "DAMAGED" : "TAKEN_OUT");
    const uses = [...new Map(hit.flatMap((h) => h.cards.flatMap((c) => {
      const u = h.o.fromStock.get(c.id);
      return u ? [[u.id, { u, h }] as const] : [];
    }))).values()];
    const adjOf = (i: number) => saved.find((s) => s.line === i + 1)!;
    const ids = [...used].sort();
    const wip = wipChanges(touched, new Map(ids.map((id) => [id, "WAITING"])));
    // The adjustment itself takes the piece off; this is only what is left over.
    for (const h of hit) {
      const w = wip.get(h.card.wipLabel);
      if (w) w.delta += adjOf(h.i).qty;
    }
    return [
      ...holdCards(rawDb, touched),
      ...[...wip.values()].filter((w) => w.delta !== 0).map((w) => wipDelta(rawDb, orgId, w, w.delta)),
      // Who made the piece, before the card forgets it.
      ...hit.flatMap((h) => h.cards.map((c) => buildJobCardEventStatement(rawDb, {
        jobCardId: c.id, productionOrderId: h.o.id, eventType: "COMPLETED_DATE_CLEARED", source: "ui", actorUserId: actor.id, actorName: actor.name,
        payload: {
          // No `from`: that would list it as a date lost by mistake (job-cards.ts).
          reason: why(h.i), adjNo: adjOf(h.i).adjNo, dept: c.departmentCode, wipCode: c.wipLabel,
          ...Object.fromEntries(FACTS.map((f) => [f, col(c.row, f) ?? null])),
          minutes: col(c.row, "actual_minutes") ?? col(c.row, "est_minutes") ?? null,
          productionTimeMinutes: col(c.row, "production_time_minutes") ?? null, qty: c.wipQty,
        },
      }))),
      rawDb
        .prepare(
          `UPDATE job_cards SET status = 'WAITING', ${FACTS.map((f) => `${f} = NULL`).join(", ")}, actual_minutes = NULL, overdue = 'PENDING',
                  distributed_at = NULL, distributed_by = NULL, updated_at = ? WHERE id IN (${marks(ids)})`,
        )
        .bind(nowIso, ...ids),
      clearPics(rawDb, ids),
      ...hit.flatMap((h) => h.cards.map((c) => logMove(rawDb, orgId, c.id, c.status, "WAITING", why(h.i)))),
      // A piece that came from dead stock leaves for good: it does not go back.
      ...uses.flatMap(({ u, h }) => {
        const text = `Taken out by ${adjOf(h.i).adjNo}`;
        return [
          rawDb
            .prepare(
              `INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, use_id, sales_order_id, sales_order_no,
                 po_id, po_no, reason, notes, created_at, created_by, created_by_name)
               VALUES (?, ?, ?, 'NOT_RETURNED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(`spr-${u.id}`, orgId, u.spareId, u.qty, u.id, u.soId, u.soNo, h.o.id, h.o.poNo, text, str(lines[h.i].notes) || null, nowIso, actor.id, actor.name),
          rawDb.prepare("UPDATE spare_wip_uses SET active = 0, closed_at = ?, closed_reason = ? WHERE id = ?").bind(nowIso, text, u.id),
          rawDb.prepare("UPDATE spare_wip_use_cards SET active = 0 WHERE use_id = ?").bind(u.id),
        ];
      }),
      ...hit.flatMap((h) => h.cards.flatMap((c) => {
        const old = `damaged:${adjOf(h.i).id}:`;
        return [
          // The labour was paid: the rows stay, under a name the next completion does not find.
          rawDb.prepare("UPDATE cost_ledger SET ref_id = ? WHERE type = 'LABOR_POSTED' AND ref_type = 'JOB_CARD' AND ref_id = ?").bind(old + c.id, c.id),
          rawDb.prepare("UPDATE labor_post_marks SET job_card_id = ? WHERE job_card_id = ?").bind(old + c.id, c.id),
          ...(alone(h.o, c)
            ? [
                rawDb
                  .prepare("UPDATE rm_consume_marks SET wip_key = ? WHERE po_id = ? AND wip_key = ? AND dept_code = ?")
                  .bind(old + c.wipKey, h.o.id, c.wipKey, c.departmentCode),
              ]
            : h.o.fromStock.has(c.id)
              ? [rawDb.prepare("UPDATE rm_consume_marks SET wip_key = ? WHERE job_card_id = ?").bind(old + c.id, c.id)]
              : []),
        ];
      })),
      ...touched.filter((o) => state.get(o.id)?.legacyConsumed).map((o) => {
        const h = hit.find((x) => x.o === o)!;
        return tombstone(rawDb, o.id, `damaged:${adjOf(h.i).id}`, h.card, nowIso);
      }),
      ...touched.flatMap((o) => keepIssued(rawDb, o, state.get(o.id), oldWay.get(o.id) ?? [], damagedSlices, nowIso)),
      // Its production order did make it: that stays done. The new piece is
      // needed again and goes on a new one.
      rawDb
        .prepare(`UPDATE work_order_cards SET active = 0, closed_reason = 'DONE' WHERE active = 1 AND job_card_id IN (${marks(ids)})`)
        .bind(...ids),
    ];
  };
  return {
    pieces, also, poIds: touched.map((o) => o.id), people: await workersOnCards(db, used),
    taken: hit.map((h) => ({
      docType: h.o.docType, docId: h.o.docId, poNo: h.o.poNo, wipCode: h.card.wipLabel, steps: h.cards.map((c) => c.deptName),
      qty: wipCardQty(h.card, { id: h.o.id, quantity: num(h.o.row.quantity) }), fromStock: h.o.fromStock.has(h.card.id), line: h.i + 1,
    })),
  };
}

function keepIssued(
  db: D1Database, o: Order, state: PoConsumeState | undefined, lines: RequiredLine[], damaged: Set<string>, nowIso: string,
): D1PreparedStatement[] {
  if (!state?.legacyConsumed) return [];
  const slices = new Map(lines.map((l) => [sliceKey(l.wipKey, l.consumeDept), l]));
  return [...slices].filter(([k]) => !damaged.has(`${o.id}|${k}`)).map(([, l]) =>
    db
      .prepare(
        `INSERT INTO rm_consume_marks (id, po_id, wip_key, dept_code, job_card_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)
         ON CONFLICT (po_id, wip_key, dept_code) DO NOTHING`,
      )
      .bind(`rmk-${crypto.randomUUID()}`, o.id, l.wipKey, l.consumeDept, nowIso));
}
