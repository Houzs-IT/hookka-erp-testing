// ---------------------------------------------------------------------------
// finish-scanned-card: one scanned card with everything behind it, stored whole or
// not at all (lib/saved-whole.ts). Shared by the three scan routes, the foam pair
// rule and the clean-up of half-scanned cards.
// ---------------------------------------------------------------------------
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../worker";
import { applyWipInventoryChange, ensurePendingMigrations, type JobCardRow, type ProductionOrderRow } from "../routes/production-orders/_helpers";
import { todayYmdMY } from "../../lib/utils";
import { ensureDeadStockTable } from "./dead-stock-marks";
import { ensureJobCardCompletedAt } from "./job-card-completed-at";
import { recordScanEvents } from "./job-card-events";
import { consumeRawMaterialsForJobCard, ensureLaborPostMarksTable, ensureRmConsumeMarksTable, postJobCardLabor, readMaterialOf, type ConsumeReads } from "./po-cost-cascade";
import { canTryAgain, isOpenTransaction, savedWhole, throwIfCanTryAgain, tolerant, whenSaved } from "./saved-whole";
import { rollupScannedCard, type ScanRollup } from "./scan-piece-claim";

/** What the steps add to the database at run time: once per server, before the
 *  transaction, so none of it is undone or keeps a table locked. */
export async function readyToFinishCards(db: D1Database): Promise<void> {
  await ensureJobCardCompletedAt(db);
  await ensurePendingMigrations(db);
  await ensureLaborPostMarksTable(db);
  await ensureRmConsumeMarksTable(db);
  await ensureDeadStockTable(db);
}

/**
 * The cards of the order, locked until the transaction ends: a second phone on the
 * same card, or on the step before it, waits here. Always in one order, so nobody
 * waits in a circle. Sofa sewing draws the cut of its whole set once, so there the
 * cards of the set's other orders wait too.
 */
export async function lockCardsOf(db: D1Database, po: ProductionOrderRow, card: JobCardRow): Promise<JobCardRow[]> {
  if (!isOpenTransaction(db)) {
    return (await db.prepare("SELECT * FROM job_cards WHERE productionOrderId = ?").bind(po.id).all<JobCardRow>()).results ?? [];
  }
  const set = po.companySOId || po.companyCOId;
  const wholeSet = !!set && po.itemCategory === "SOFA" && (card.departmentCode || "").toUpperCase() === "FAB_SEW";
  const rows = await (wholeSet
    ? db
        .prepare(
          `SELECT * FROM job_cards
            WHERE productionOrderId IN (SELECT id FROM production_orders WHERE id = ? OR companySOId = ? OR companyCOId = ?)
            ORDER BY id FOR UPDATE`,
        )
        .bind(po.id, set, set)
    : db.prepare("SELECT * FROM job_cards WHERE productionOrderId = ? ORDER BY id FOR UPDATE").bind(po.id)
  ).all<JobCardRow>();
  return (rows.results ?? []).filter((c) => c.productionOrderId === po.id);
}

/** The material the cards of this order take, read before their transaction. Undefined
 *  when it cannot be worked out: then the step that takes it fails, and is logged. */
export async function materialOf(db: D1Database, poId: string, lookups?: D1Database): Promise<(() => ConsumeReads) | undefined> {
  try {
    return await readMaterialOf(db, poId, lookups);
  } catch (err) {
    throwIfCanTryAgain(err);
    return undefined;
  }
}

/**
 * Per-WIP raw material of a finished card (owner 2026-11-23: 「完成了就扣 每个wip
 * 完成的就扣」). Idempotent per (order, WIP, department). Material the books refuse is
 * logged and never keeps the card open: the work physically happened.
 */
export async function consumeRmForScannedJc(
  db: D1Database,
  poId: string,
  jc: { id: string; wipKey?: string | null; departmentCode?: string | null },
  reads?: ConsumeReads,
): Promise<void> {
  try {
    await consumeRawMaterialsForJobCard(
      db,
      poId,
      { id: jc.id, wipKey: jc.wipKey ?? "", departmentCode: jc.departmentCode ?? "" },
      { reads },
    );
  } catch (err) {
    throwIfCanTryAgain(err);
    console.error("[consumeRmForScannedJc] cascade failed", {
      poId,
      jobCardId: jc.id,
      dept: jc.departmentCode,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * A step the data itself refuses fails every time: the worker did the work, so the card
 * is finished without that step, as raw material always was. It is kept in audit_dlq,
 * where System Health counts it. What a second try could do is thrown.
 */
async function orKeepForUs(db: D1Database, po: ProductionOrderRow, card: JobCardRow, step: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    throwIfCanTryAgain(err);
    const why = err instanceof Error ? err.message : String(err);
    console.error("[finish-scanned-card] card finished without a step", { poId: po.id, jobCardId: card.id, step, err: why });
    await whenSaved(db, async (saved) => {
      try {
        await saved
          .prepare("INSERT INTO audit_dlq (id, original_payload, error_message, error_kind, attempted_at) VALUES (?, ?, ?, ?, ?)")
          .bind(`dlq_${crypto.randomUUID().slice(0, 12)}`, JSON.stringify({ poId: po.id, jobCardId: card.id, step }), why.slice(0, 1024), "job_card.step_failed", new Date().toISOString())
          .run();
      } catch (e) {
        console.error("[finish-scanned-card] could not keep it either", card.id, e);
      }
    });
  }
}

/** Labour, WIP stock and raw material of a card that was just completed. The rows that
 *  other orders need too come last, WIP before material as in scan-bulk.ts: they are
 *  held until the transaction ends. */
export async function postFinishedCard(
  db: D1Database,
  p: { po: ProductionOrderRow; card: JobCardRow; cards: JobCardRow[]; before: string | null; orgId: string; source: string; material?: () => ConsumeReads },
): Promise<void> {
  const { po, card } = p;
  const cards = p.cards.map((c) => (c.id === card.id ? { ...c, ...card } : c));
  await orKeepForUs(db, po, card, "labour", async () => { await postJobCardLabor(db, card.id, po.id); });
  await orKeepForUs(db, po, card, "WIP stock", async () => {
    await applyWipInventoryChange(db, po, card, "COMPLETED", cards, p.before, { orgId: p.orgId, source: p.source });
  });
  await consumeRmForScannedJc(tolerant(db), po.id, card, p.material?.());
}

/**
 * `fill` puts the names on the pieces and says how the card is rolled up; null = this
 * scan took no place, and nothing is stored. It may run again from the start.
 * Answers null then, else what `fill` said and the card as it now stands.
 */
export async function finishScannedCard<F extends { startCard: boolean; write?: boolean }>(
  db: D1Database,
  p: {
    po: ProductionOrderRow;
    card: JobCardRow;
    nowIso: string;
    today: string;
    orgId: string;
    by: { workerName: string; sessionUserId: unknown };
    /** One handle for all cards of a scan: the parts list is read once (see materialOf). */
    lookups?: D1Database;
    fill: (tx: D1Database) => Promise<F | null>;
  },
): Promise<(ScanRollup & { filled: F }) | null> {
  await readyToFinishCards(db);
  const isDone = p.card.status === "COMPLETED" || p.card.status === "TRANSFERRED";
  const material = isDone ? undefined : await materialOf(db, p.po.id, p.lookups);
  return savedWhole(db, async (tx) => {
    const locked = isOpenTransaction(tx) ? await lockCardsOf(tx, p.po, p.card) : null;
    const filled = await p.fill(tx);
    if (!filled) return null;
    const rollup = await rollupScannedCard(tx, p.card, { nowIso: p.nowIso, today: p.today, startCard: filled.startCard, write: filled.write });
    const { mergedJc, eventsBefore, jcJustCompleted } = rollup;
    if (filled.write !== false) await recordScanEvents(tx, eventsBefore, mergedJc, p.by);
    if (jcJustCompleted) {
      const cards = locked ?? (await lockCardsOf(tx, p.po, p.card));
      await postFinishedCard(tx, { po: p.po, card: mergedJc, cards, before: p.card.status, orgId: p.orgId, source: "SCAN", material });
    }
    return { ...rollup, filled };
  });
}

/**
 * A card finished today or yesterday: its scan may have been cut off after the card
 * was saved, so whoever scans it again brings the order up to date. Older cards are
 * history: a scan of an old sticker changes nothing on its order.
 */
export function finishedLately(card: Pick<JobCardRow, "status" | "completedDate">): boolean {
  if (card.status !== "COMPLETED" && card.status !== "TRANSFERRED") return false;
  const yesterday = new Date(Date.parse(`${todayYmdMY()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return (card.completedDate ?? "") >= yesterday;
}

/** On the scan routes a refusal of the database is always "try again" (503): what was
 *  being saved was undone, and the next scan goes on from there. */
export const answerTryAgain: MiddlewareHandler<Env> = async (c: Context<Env>, next) => {
  await next();
  if (!c.error || c.res.status === 503 || !canTryAgain(c.error)) return;
  console.error("[scan] not saved, the phone tries again", c.error);
  c.res = undefined;
  c.res = c.json({ success: false, error: "The database is briefly unavailable. Please try again.", transient: true }, 503, { "Retry-After": "2" });
};
