// ---------------------------------------------------------------------------
// scan-bulk — one phone report completes many job cards together.
//
// The normal scan completion (POST /api/production-orders/:id/scan-complete)
// takes 60 to 80 queries per card, about 2 seconds each on the live database.
// Here the cards of a report are read together, checked together and saved in
// ONE transaction, so 50 cards cost about as many queries as one.
//
// The rules are not copied. Each step calls the function the normal scan uses,
// or the pure part of it:
//   lock        enforcedSequenceBlockers / sequenceGuardIdsFor
//   PIC, card   completeWholeCardsStatements (scan-piece-claim.ts)
//   WIP stock   applyCardWipChange, run against a recorder
//   labour      planLaborForCards, materials planMaterialsForCards
//   order       derivePoProgress, frontierDept, upholsteryOutcome
// tests/scan-bulk.test.mjs completes the same cards both ways and compares
// every table.
//
// Only plain cards are taken (`verdict`). Anything else, and everything when
// the transaction is refused, goes through the normal scan one by one, so this
// file can only make a report faster, never the only way it can succeed.
//
// With `finishOrders` (Packing stickers of "Scan many") a card may finish its
// order. After the commit those orders get what the normal scan gives them, all
// at once: Fibre finished with Packing, goods, Floor place, sales order.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { todayYmdMY } from "../../lib/utils";
import {
  applyCardWipChange, cascadePoCompletionToCO, cascadePoCompletionToSO, cascadeUpholsteryToCO, derivePoProgress, ensurePendingMigrations, ensurePiecePicsRackingColumn,
  fireAndForgetSyncJc, invalidateProductionCachesAfterScan, scheduleFireAndForget, sequenceGuardIdsFor, upholsteryOutcome,
  type JobCardRow, type PiecePicRow, type ProductionOrderRow,
} from "../routes/production-orders/_helpers";
import { READY_TO_SHIP_FROM_SQL } from "./ready-to-ship-guard";
import { loadDeadStockOrderIds } from "./dead-stock-marks";
import { postProductionOrdersCompletion } from "./fg-completion";
import { finishFibreWithPacking } from "./fibre-with-packing";
import { isPillow } from "../../lib/delivery-pipeline";
import { memoReads } from "./db-reads";
import { namedBlockers } from "./blocker-parts";
import { diffJobCardEvents, jobCardEventRow, JOB_CARD_EVENT_COLUMNS } from "./job-card-events";
import { ensureJobCardCompletedAt, observedCompletionAt } from "./job-card-completed-at";
import { loadIssuedCards } from "./outsource-issue";
import { frontierDept } from "./po-current-department";
import { computeRequiredLines, planLaborForCards, planMaterialsForCards } from "./po-cost-cascade";
import { completeWholeCardsStatements, observedOn } from "./scan-piece-claim";
import { blockerMessage, type SequenceCard } from "./sequence-lock";
import { coveringFabCut, enforcedSequenceBlockers, isMergedFabCut } from "./sequence-lock-scope";
import { abortIf, loadPartStockOrderIds, str, type Row } from "./work-order-tables";
import { bumpWorkers } from "./worker-pack-version";

/** Entered in the office: on which date it was finished, and by whom entered. */
export type OfficeEntry = { date: string; userId: string | null };

type Verdict = { kind: "ready" } | { kind: "refused"; reason: string } | { kind: "normal" };

/** Cards saved in one transaction. */
export const BULK_CARDS = 100;
const DONE = new Set(["COMPLETED", "TRANSFERRED"]);
const marks = (list: unknown[]): string => list.map(() => "?").join(", ");
const uniq = (list: (string | null | undefined)[]): string[] => [...new Set(list.filter((x): x is string => !!x))];
const groupBy = <T,>(list: T[], key: (x: T) => string): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const x of list) {
    const l = out.get(key(x));
    if (l) l.push(x);
    else out.set(key(x), [x]);
  }
  return out;
};

type Group = {
  orders: Map<string, ProductionOrderRow>;
  cardsOf: Map<string, JobCardRow[]>;
  /** The orders of one sales (or consignment) order. */
  ordersOf: Map<string, ProductionOrderRow[]>;
};
const docOf = (po: ProductionOrderRow): string => po.salesOrderId || po.consignmentOrderId || po.id;

/** These production orders, every other one of the same sales order, and all
 *  their cards. */
async function loadGroup(db: D1Database, poIds: string[]): Promise<Group> {
  const pos = db.prepare(`SELECT * FROM production_orders po WHERE ${GROUP_SQL(poIds)} ORDER BY po.id`).bind(...groupBinds(poIds));
  const cards = db
    .prepare(`SELECT jc.* FROM job_cards jc WHERE jc.productionOrderId IN (SELECT po.id FROM production_orders po WHERE ${GROUP_SQL(poIds)}) ORDER BY jc.sequence, jc.id`)
    .bind(...groupBinds(poIds));
  const [orders, all] = await Promise.all([pos.all<ProductionOrderRow>(), cards.all<JobCardRow>()]);
  const list = orders.results ?? [];
  return {
    orders: new Map(list.map((o) => [o.id, o])),
    cardsOf: groupBy(all.results ?? [], (c) => c.productionOrderId),
    ordersOf: groupBy(list, docOf),
  };
}
const GROUP_SQL = (poIds: string[]): string => {
  const same = (field: string) =>
    `po.${field} IN (SELECT o.${field} FROM production_orders o WHERE o.id IN (${marks(poIds)}) AND COALESCE(o.${field}, '') <> '')`;
  return `(po.id IN (${marks(poIds)}) OR ${same("salesOrderId")} OR ${same("consignmentOrderId")})`;
};
const groupBinds = (poIds: string[]): string[] => [...poIds, ...poIds, ...poIds];

/** Product → the base model its orders are cut under: the active BOM first,
 *  then the newest (withCoveringFabCut, po-current-department.ts). */
export async function loadBaseModels(db: D1Database, poIds: string[]): Promise<Map<string, string>> {
  const res = await db
    .prepare(
      `SELECT productCode, baseModel FROM bom_templates
        WHERE productCode IN (SELECT po.productCode FROM production_orders po WHERE ${GROUP_SQL(poIds)})
        ORDER BY CASE WHEN versionStatus = 'ACTIVE' THEN 0 ELSE 1 END, effectiveFrom DESC`,
    )
    .bind(...groupBinds(poIds))
    .all<{ productCode: string; baseModel: string | null }>();
  const out = new Map<string, string>();
  for (const r of res.results ?? []) if (!out.has(r.productCode)) out.set(r.productCode, r.baseModel ?? "");
  return out;
}

export type BulkScan = {
  verdict(cardId: string): Verdict;
  /** Completes the cards that are ready. `alsoRun` joins the transaction.
   *  Returns the cards that were done; the rest were left untouched. */
  complete(
    cardIds: string[],
    alsoRun: (done: string[]) => D1PreparedStatement[],
  ): Promise<string[]>;
  /** The orders of the last `complete` were worked out too. */
  settled(): boolean;
};

/** Read everything the cards of one report need. `db` must read fresh. */
export async function openBulkScan(
  c: Context<Env>,
  db: D1Database,
  // `scanned`: the pieces whose sticker was scanned, when not the whole card.
  p: {
    orgId: string; dept: string; workerIds: string[]; cards: { id: string; poId: string; scanned?: number[] }[]; office?: OfficeEntry;
    /** Take the cards that finish their order too, Packing among them. */
    finishOrders?: boolean;
    /** One sticker for the whole step (completeWholeCardsStatements). */
    wholeStep?: boolean;
  },
): Promise<BulkScan> {
  const normalOnly: BulkScan = { verdict: () => ({ kind: "normal" }), complete: async () => [], settled: () => false };
  // Packing finishes goods: only for a caller that asked for that. An outsource
  // worker's scan may need the office's approval.
  if ((p.dept === "PACKING" && !p.finishOrders) || p.cards.length === 0) return normalOnly;
  await ensurePendingMigrations(db);
  await ensureJobCardCompletedAt(db);
  await ensurePiecePicsRackingColumn(db);

  const wanted = p.cards.map((x) => x.id);
  const people = p.workerIds;
  const poIds = uniq(p.cards.map((x) => x.poId));
  const [group, baseModels, slotRes, dead, extras, issued, staff] = await Promise.all([
    loadGroup(db, poIds),
    loadBaseModels(db, poIds),
    db.prepare(`SELECT * FROM piece_pics WHERE jobCardId IN (${marks(wanted)})`).bind(...wanted).all<PiecePicRow>(),
    loadDeadStockOrderIds(db),
    loadPartStockOrderIds(db),
    loadIssuedCards(db, p.orgId, wanted),
    db.prepare(`SELECT id, name, isOutsource FROM workers WHERE id IN (${marks(people)})`).bind(...people).all<Row>(),
  ]);
  const workers = people.flatMap((id) => {
    const w = (staff.results ?? []).find((r) => str(r.id) === id);
    const outsource = w?.isOutsource ?? w?.is_outsource;
    return w && !(outsource === true || Number(outsource) === 1) ? [{ id, name: str(w.name) }] : [];
  });
  if (workers.length !== people.length) return normalOnly;
  const slotsOf = groupBy(slotRes.results ?? [], (s) => s.jobCardId);
  const scannedOf = new Map(p.cards.map((x) => [x.id, x.scanned]));
  /** A sticker for a piece its card no longer has: the normal scan says so. */
  const hasPieces = (id: string): boolean => {
    const slots = slotsOf.get(id) ?? [];
    return slots.length === 0 || (scannedOf.get(id) ?? []).every((n) => slots.some((s) => Number(s.pieceNo) === n));
  };
  /** The order's cards, and the Fab Cut card of its set when a sibling has it. */
  const chain = (po: ProductionOrderRow): JobCardRow[] => {
    const own = group.cardsOf.get(po.id) ?? [];
    if (!own.some((x) => x.departmentCode === "FAB_SEW")) return own;
    const cuts = (group.ordersOf.get(docOf(po)) ?? [])
      .flatMap((o) => group.cardsOf.get(o.id) ?? [])
      .filter((x) => x.departmentCode === "FAB_CUT");
    const order = { ...po, baseModel: baseModels.get(po.productCode ?? "") ?? null };
    const have = new Set(own.map((x) => x.id));
    return [...own, ...(coveringFabCut(order, cuts as SequenceCard[]) as JobCardRow[]).filter((x) => !have.has(x.id))];
  };

  const inReport = new Set(wanted);
  const cardById = new Map([...group.cardsOf.values()].flat().map((x) => [x.id, x]));
  const verdict = (cardId: string): Verdict => {
    const card = cardById.get(cardId);
    const po = card && group.orders.get(card.productionOrderId);
    const plain =
      card && po && (card.departmentCode ?? "").toUpperCase() === p.dept &&
      ["WAITING", "IN_PROGRESS", "PAUSED"].includes(card.status) &&
      ["PENDING", "IN_PROGRESS"].includes(po.status) &&
      !dead.has(po.id) && !issued.has(cardId) && !card.pic1Id && !card.pic2Id &&
      // A carton's sticker packs the order's other pillows, and a stock order's
      // piece is offered to other orders: the normal scan does both.
      !(p.dept === "PACKING" && (isPillow(po) || po.isStock || (po as { is_stock?: unknown }).is_stock)) &&
      (slotsOf.get(cardId) ?? []).every((s) => !s.pic1Id && !s.pic2Id) && hasPieces(cardId);
    if (!plain) return { kind: "normal" };
    const blockers = enforcedSequenceBlockers(card as SequenceCard, chain(po) as SequenceCard[]);
    if (blockers.length === 0) return { kind: "ready" };
    if (blockers.some((b) => inReport.has(b.id))) return { kind: "normal" };
    const cardOf = (id: string) => {
      const step = cardById.get(id);
      const order = step && group.orders.get(step.productionOrderId);
      return step && { ...step, productCode: order?.productCode, orderId: step.productionOrderId, orderNo: order?.poNo };
    };
    return { kind: "refused", reason: blockerMessage(namedBlockers(blockers, cardOf, po.id)) };
  };

  let settled = false;
  const complete: BulkScan["complete"] = async (cardIds, alsoRun) => {
    settled = false;
    const nowIso = new Date().toISOString();
    const today = p.office?.date ?? todayYmdMY();
    const observed = p.office ? observedOn(today, nowIso) : observedCompletionAt(nowIso);
    const memo = memoReads(db);
    const abort = (condition: string, binds: unknown[]) => abortIf(db, condition, binds);
    const done: { po: ProductionOrderRow; before: JobCardRow; after: JobCardRow }[] = [];
    const wip = wipRecorder(memo);
    for (const id of cardIds) {
      if (verdict(id).kind !== "ready") continue;
      const before = cardById.get(id)!;
      const po = group.orders.get(before.productionOrderId)!;
      const after: JobCardRow = {
        ...before, status: "COMPLETED", completedDate: today, completedAt: observed, overdue: "COMPLETED",
        pic1Id: workers[0].id, pic1Name: workers[0].name, pic2Id: workers[1]?.id ?? null, pic2Name: workers[1]?.name ?? "",
      };
      const siblings = (group.cardsOf.get(po.id) ?? []).map((x) => (x.id === id ? after : x));
      // Finishing a customer's order makes finished goods.
      if (!p.finishOrders && !extras.has(po.id) && derivePoProgress(po, siblings).status === "COMPLETED") continue;
      await applyCardWipChange(wip.db, po, after, "COMPLETED", siblings, before.status, {
        alsoDone: done.filter((d) => d.before.departmentCode === "FAB_SEW").map((d) => d.before.id),
      });
      group.cardsOf.set(po.id, siblings);
      cardById.set(id, after);
      done.push({ po, before, after });
    }
    const undo = () => {
      for (const { po, before } of done) {
        cardById.set(before.id, before);
        group.cardsOf.set(po.id, (group.cardsOf.get(po.id) ?? []).map((x) => (x.id === before.id ? before : x)));
      }
    };
    if (done.length === 0) return [];
    const ids = done.map((d) => d.before.id);
    const inIds = marks(ids);
    try {
      const [materials, labour] = await Promise.all([
        planMaterialsForCards(memo, done.map((d) => ({ po: d.po, jc: d.after }))),
        planLaborForCards(db, done.map((d) => d.after), workers.map((w) => w.id)),
      ]);
      if (!materials) {
        undo();
        return [];
      }
      const upstream = uniq(
        done.flatMap((d) => sequenceGuardIdsFor(d.before as SequenceCard, chain(d.po) as SequenceCard[])),
      ).filter((id) => !ids.includes(id));
      const byStatus = groupBy(done, (d) => d.before.status);
      const poIds = uniq(done.map((d) => d.po.id));
      const events = done.flatMap((d) =>
        diffJobCardEvents(d.before, d.after, p.office
          ? { actorUserId: p.office.userId, actorName: null, source: "ui" }
          : { actorUserId: null, actorName: workers[0].name, source: "scan" }));

      await db.batch([
        ...alsoRun(ids),
        // Hold the cards; from here nobody else can move them. Then look again
        // at everything the checks above were based on.
        db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${inIds})`).bind(...ids),
        abort(
          [
            ...[...byStatus.keys()].map((s) => {
              const n = byStatus.get(s)!.length;
              return `(SELECT COUNT(*) FROM job_cards WHERE id IN (${marks(byStatus.get(s)!)}) AND status = ? AND COALESCE(pic1Id, '') = '') <> ${n}`;
            }),
            `EXISTS (SELECT 1 FROM production_orders WHERE id IN (${marks(poIds)}) AND status IN ('ON_HOLD', 'CANCELLED'))`,
            ...(upstream.length > 0
              ? [`EXISTS (SELECT 1 FROM job_cards WHERE id IN (${marks(upstream)}) AND status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED'))`]
              : []),
            // The card's last recorded move was this very one: its stock is booked
            // already (applyCardWipChange, FIX B).
            `EXISTS (SELECT 1 FROM job_cards jc WHERE jc.id IN (${inIds}) AND
                (SELECT latest.to_status || '>' || COALESCE(latest.from_status, '~') FROM wip_cascade_log latest
                  WHERE latest.org_id = ? AND latest.job_card_id = jc.id
                  ORDER BY latest.applied_at DESC, latest.seq DESC LIMIT 1) = 'COMPLETED>' || jc.status)`,
          ].join(" OR "),
          [...[...byStatus].flatMap(([s, l]) => [...l.map((d) => d.before.id), s]), ...poIds, ...upstream, ...ids, p.orgId],
        ),
        db
          .prepare(
            `INSERT INTO wip_cascade_log (org_id, job_card_id, from_status, to_status, source, attempt)
             SELECT CAST(? AS TEXT), jc.id, jc.status, 'COMPLETED', '${p.office ? "PATCH" : "SCAN"}',
                    (SELECT COUNT(*) FROM wip_cascade_log prior
                      WHERE prior.org_id = ? AND prior.job_card_id = jc.id
                        AND prior.from_status = jc.status AND prior.to_status = 'COMPLETED')
               FROM job_cards jc WHERE jc.id IN (${inIds})`,
          )
          .bind(p.orgId, p.orgId, ...ids),
        ...completeWholeCardsStatements(db, {
          cards: done.map((d) => ({
            id: d.before.id, productionOrderId: d.po.id, pieces: Math.max(1, Math.floor(d.before.wipQty || 1)),
            hasSlots: slotsOf.has(d.before.id), scanned: scannedOf.get(d.before.id),
          })),
          workers, nowIso, today, byHand: !!p.office, wholeStep: p.wholeStep, abortIf: abort,
        }),
        ...insertRows(db, `INSERT INTO job_card_events (${JOB_CARD_EVENT_COLUMNS})`, events.map(jobCardEventRow)),
        ...wip.statements(db),
        ...labour,
        ...materials.statements,
        ...(materials.overdrawn ? [abort(materials.overdrawn, [])] : []),
      ]);
    } catch (e) {
      undo();
      throw e;
    }
    // The cards had nobody on them, so these are all the people whose minutes moved.
    await bumpWorkers(db, workers.map((w) => w.id));
    for (const d of done) slotsOf.set(d.before.id, []);

    // Saved. What follows is worked out again from the cards, so a failure here
    // leaves nothing half counted; it is tried again like the normal scan does.
    const poIds = uniq(done.map((d) => d.po.id));
    const sheets = !!(c.env as { GOOGLE_SHEETS_SA_KEY?: string } | undefined)?.GOOGLE_SHEETS_SA_KEY;
    for (let attempt = 1; attempt <= 3 && !settled; attempt++) {
      try {
        // Fibre first: an order with an open Fibre card is not complete.
        if (p.finishOrders) {
          // Over the request's own handle, as the normal scan calls it (it reads fresh itself).
          for (const f of await finishFibreWithPacking(c.var.DB, poIds, { strict: true, lookups: memo })) {
            if (sheets) scheduleFireAndForget(c, fireAndForgetSyncJc(c, f.card, f.po));
          }
        }
        const finished = await settleOrders(db, poIds, baseModels, nowIso);
        if (p.finishOrders && finished.length > 0) {
          // What each order still needs, asked through `memo`: a material is looked
          // up once, not once for every order that uses it.
          const lines = new Map<string, Awaited<ReturnType<typeof computeRequiredLines>>>();
          for (const o of finished) lines.set(o.id, await computeRequiredLines(memo, o));
          const reads = { state: new Map(), orders: new Map(), lines };
          const { failed } = await postProductionOrdersCompletion(db, finished.map((o) => o.id), reads);
          // As on the normal scan: the five-minute job posts these.
          for (const [poId, err] of failed) console.error("[scan-bulk] goods not posted", poId, err);
          await cascadePoCompletionToSO(db, finished.map((o) => o.salesOrderId));
          await cascadePoCompletionToCO(db, finished.map((o) => o.consignmentOrderId));
        }
        settled = true;
      } catch (e) {
        console.error(`[scan-bulk] the orders of ${poIds.length} pieces could not be updated (attempt ${attempt}/3)`, e);
      }
    }
    await invalidateProductionCachesAfterScan(c);
    if (sheets) for (const d of done) scheduleFireAndForget(c, fireAndForgetSyncJc(c, d.after, d.po));
    // Packing not followed up: the caller's normal scan finds the card done and does it.
    return p.finishOrders && !settled ? [] : ids;
  };
  return { verdict, complete, settled: () => settled };
}

const insertRows = (db: D1Database, head: string, rows: unknown[][]): D1PreparedStatement[] => {
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const part = rows.slice(i, i + 200);
    out.push(db.prepare(`${head} VALUES ${part.map((r) => `(${marks(r)})`).join(", ")}`).bind(...part.flat()));
  }
  return out;
};

/** Current department, status, progress, and what the sales orders make of it.
 *  Answers the orders that are now complete. */
async function settleOrders(db: D1Database, poIds: string[], baseModels: Map<string, string>, nowIso: string): Promise<ProductionOrderRow[]> {
  const [group, sos] = await Promise.all([
    loadGroup(db, poIds),
    db
      .prepare(`SELECT id, status FROM sales_orders WHERE id IN (SELECT o.salesOrderId FROM production_orders o WHERE o.id IN (${marks(poIds)}))`)
      .bind(...poIds)
      .all<{ id: string; status: string }>(),
  ]);
  const writes: D1PreparedStatement[] = [];
  const same = new Map<string, { set: unknown[]; ids: string[] }>();
  const put = (id: string, set: unknown[]) => {
    const k = JSON.stringify(set);
    const g = same.get(k);
    if (g) g.ids.push(id);
    else same.set(k, { set, ids: [id] });
  };
  const deptOnly = new Map<string, string[]>();
  for (const id of poIds) {
    const po = group.orders.get(id);
    if (!po) continue;
    const cards = group.cardsOf.get(id) ?? [];
    const dept = frontierDept(cards);
    if (po.status === "ON_HOLD" || po.status === "CANCELLED") {
      deptOnly.set(dept, [...(deptOnly.get(dept) ?? []), id]);
    } else {
      const next = derivePoProgress(po, cards);
      Object.assign(po, { status: next.status, progress: next.progress, completedDate: next.completedDate });
      put(id, [next.status, next.progress, next.completedDate, dept]);
    }
    // A sofa set's one Fab Cut card moves its other orders on too.
    const cut = cards.find((x) => isMergedFabCut(x as SequenceCard) && DONE.has(x.status));
    if (!cut || po.itemCategory !== "SOFA") continue;
    for (const sib of group.ordersOf.get(docOf(po)) ?? []) {
      const own = group.cardsOf.get(sib.id) ?? [];
      if (
        sib.id === id || sib.itemCategory !== "SOFA" || ["COMPLETED", "CANCELLED"].includes(sib.status) ||
        own.some((x) => x.departmentCode === "FAB_CUT") ||
        str(sib.fabricCode) !== str(cut.wipKey).split("::")[2] ||
        (baseModels.get(sib.productCode ?? "") || str(sib.productCode)) !== str(cut.wipKey).split("::")[1]
      ) continue;
      deptOnly.set(frontierDept(own), [...(deptOnly.get(frontierDept(own)) ?? []), sib.id]);
    }
  }
  for (const { set, ids } of same.values()) {
    writes.push(
      db
        .prepare(
          `UPDATE production_orders SET status = ?, progress = ?, completedDate = ?, currentDepartment = ?, updated_at = ?
            WHERE id IN (${marks(ids)}) AND status NOT IN ('ON_HOLD', 'CANCELLED')`,
        )
        .bind(...set, nowIso, ...ids),
    );
  }
  for (const [dept, ids] of deptOnly) {
    writes.push(
      db.prepare(`UPDATE production_orders SET currentDepartment = ?, updated_at = ? WHERE id IN (${marks(ids)})`).bind(dept, nowIso, ...ids),
    );
  }

  if ((sos.results ?? []).length > 0) {
    const stocked: string[] = [];
    const to = { READY_TO_SHIP: [] as string[], IN_PRODUCTION: [] as string[] };
    for (const so of sos.results ?? []) {
      const orders = (group.ordersOf.get(so.id) ?? []).filter((o) => o.salesOrderId === so.id);
      const cards = orders.flatMap((o) => group.cardsOf.get(o.id) ?? []).filter((x) => x.departmentCode !== "PACKING");
      const out = upholsteryOutcome(so.status, orders, cards);
      stocked.push(...out.stockedIn);
      if (out.status) to[out.status].push(so.id);
    }
    if (stocked.length > 0) {
      writes.push(db.prepare(`UPDATE production_orders SET stockedIn = 1 WHERE id IN (${marks(stocked)})`).bind(...stocked));
    }
    if (to.READY_TO_SHIP.length > 0) {
      writes.push(
        db
          .prepare(`UPDATE sales_orders SET status = 'READY_TO_SHIP', updated_at = ? WHERE id IN (${marks(to.READY_TO_SHIP)}) AND ${READY_TO_SHIP_FROM_SQL}`)
          .bind(nowIso, ...to.READY_TO_SHIP),
      );
    }
    if (to.IN_PRODUCTION.length > 0) {
      writes.push(
        db
          .prepare(`UPDATE sales_orders SET status = 'IN_PRODUCTION', updated_at = ? WHERE id IN (${marks(to.IN_PRODUCTION)}) AND status = 'READY_TO_SHIP'`)
          .bind(nowIso, ...to.IN_PRODUCTION),
      );
    }
  }
  if (writes.length > 0) await db.batch(writes);

  // One consignment order at a time: few reports have any.
  const cos = groupBy(
    poIds.map((id) => group.orders.get(id)).filter((o): o is ProductionOrderRow => !!o?.consignmentOrderId),
    (o) => o.consignmentOrderId!,
  );
  for (const [first] of cos.values()) await cascadeUpholsteryToCO(db, first.id);
  return poIds.flatMap((id) => {
    const po = group.orders.get(id);
    return po?.status === "COMPLETED" ? [po] : [];
  });
}

// ---------------------------------------------------------------------------
// WIP stock: let applyCardWipChange decide, collect what it would write.
// ---------------------------------------------------------------------------
type WipMove = { delta: number; row: { type: unknown; product: unknown; dept: unknown } | null; made: boolean };

function wipRecorder(reads: D1Database): { db: D1Database; statements(db: D1Database): D1PreparedStatement[] } {
  const moves = new Map<string, WipMove>();
  const add = (code: string, delta: number, row: WipMove["row"], made: boolean) => {
    const m = moves.get(code) ?? { delta: 0, row: null, made: false };
    m.delta += delta;
    if (row && (!m.row || (made && !m.made))) m.row = row;
    m.made ||= made;
    moves.set(code, m);
  };
  const record = (sql: string, args: unknown[]): void => {
    const text = sql.replace(/\s+/g, " ").trim();
    if (/^INSERT INTO wip_items \(id, code, type, relatedProduct, deptStatus, stockQty, status\) VALUES \(\?, \?, \?, \?, \?, \?, '(PENDING|COMPLETED)'\)/.test(text)) {
      const [, code, type, product, dept, qty] = args;
      add(String(code), Number(qty), { type, product, dept }, text.includes("'COMPLETED')"));
    } else if (/^UPDATE wip_items SET stockQty = stockQty [-+] \? WHERE code = \?$/.test(text)) {
      add(String(args[1]), Number(args[0]) * (text.includes("stockQty - ?") ? -1 : 1), null, false);
    } else {
      throw new Error(`scan-bulk does not know this stock write: ${text.slice(0, 120)}`);
    }
  };
  const prepare = (sql: string) => {
    const reader = reads.prepare(sql);
    return {
      bind: (...args: unknown[]) => {
        const bound = reader.bind(...args);
        return {
          all: () => bound.all(),
          first: () => bound.first(),
          run: async () => {
            record(sql, args);
            return { success: true, meta: { changes: 1 } };
          },
        };
      },
    };
  };
  return {
    db: { prepare } as unknown as D1Database,
    statements(db) {
      const list = [...moves].sort(([a], [b]) => a.localeCompare(b));
      const rows = (made: boolean) =>
        list.filter(([, m]) => m.row && m.made === made).map(([code, m]) => [
          `wip-dyn-${crypto.randomUUID().slice(0, 8)}`, code, m.row!.type, m.row!.product, m.row!.dept, m.delta,
          made ? "COMPLETED" : "PENDING",
        ]);
      const upsert = (list: unknown[][], tail: string) => {
        const out: D1PreparedStatement[] = [];
        for (let i = 0; i < list.length; i += 200) {
          const part = list.slice(i, i + 200);
          out.push(
            db
              .prepare(
                `INSERT INTO wip_items (id, code, type, relatedProduct, deptStatus, stockQty, status)
                 VALUES ${part.map((r) => `(${marks(r)})`).join(", ")}
                 ON CONFLICT (org_id, code) DO UPDATE SET stockQty = wip_items.stockQty + EXCLUDED.stockQty${tail}`,
              )
              .bind(...part.flat()),
          );
        }
        return out;
      };
      return [
        ...upsert(rows(false), ""),
        ...upsert(rows(true), ", deptStatus = EXCLUDED.deptStatus, status = 'COMPLETED'"),
        ...list.filter(([, m]) => !m.row && m.delta !== 0).map(([code, m]) =>
          db.prepare("UPDATE wip_items SET stockQty = stockQty + ? WHERE code = ?").bind(m.delta, code)),
      ];
    },
  };
}
