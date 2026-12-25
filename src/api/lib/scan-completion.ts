// What a scan brings along once its job card is saved: WIP stock, labour,
// materials, then the order's status, finished goods and the SO / CO. Shared by
// the three scan handlers and the pillow carton.
//
// The card is saved before any of this runs, so one failed step must not stop
// the others: it becomes a line for `movementErrors` instead. Every step but
// WIP stock can run again, which is what a repeated scan does (bookHeldCards).
import {
  applyWipInventoryChange,
  cascadePoCompletionToCO,
  cascadePoCompletionToSO,
  cascadeUpholsteryToCO,
  cascadeUpholsteryToSO,
  recomputePoStatusAndProgress,
  wipFailureText,
  type JobCardRow,
  type ProductionOrderRow,
} from "../routes/production-orders/_helpers";
import { postProductionOrderCompletion } from "./fg-completion";
import { consumeRawMaterialsForJobCard, postJobCardLabor } from "./po-cost-cascade";
import { refreshCurrentDepartment } from "./po-current-department";
import { cardsFilledFromSpare } from "./spare-wip-store";

type Card = Pick<JobCardRow, "id" | "wipKey" | "departmentCode">;

async function step(errors: string[], text: string, run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    console.error(`[scan-completion] ${text}`, err instanceof Error ? err.message : String(err));
    errors.push(text);
    return false;
  }
}

const nameOf = (po: ProductionOrderRow, card: Card): string => `${po.poNo} (${card.departmentCode ?? "step"})`;
const AGAIN = "The scan itself is saved. Scan it again today, or tell the office.";

/** Labour and materials of one completed card. Both skip what is booked. */
async function postCardCosts(db: D1Database, po: ProductionOrderRow, card: Card, errors: string[]): Promise<void> {
  await step(errors, `Labour cost was not recorded for ${nameOf(po, card)}. ${AGAIN}`, () =>
    postJobCardLabor(db, card.id, po.id));
  await step(errors, `Materials were not deducted for ${nameOf(po, card)}. ${AGAIN}`, () =>
    consumeRawMaterialsForJobCard(db, po.id, {
      id: card.id, wipKey: card.wipKey ?? "", departmentCode: card.departmentCode ?? "",
    }));
}

/** WIP stock, labour and materials of a card this scan has just completed. */
export async function postScannedCard(
  db: D1Database, orgId: string, po: ProductionOrderRow, card: JobCardRow, prevStatus: string,
): Promise<string[]> {
  const errors: string[] = [];
  await step(errors, wipFailureText(po.poNo, card.departmentCode), async () => {
    const siblings = await db
      .prepare("SELECT * FROM job_cards WHERE productionOrderId = ?")
      .bind(po.id)
      .all<JobCardRow>();
    await applyWipInventoryChange(db, po, card, "COMPLETED", siblings.results ?? [], prevStatus, { orgId, source: "SCAN" });
  });
  await postCardCosts(db, po, card, errors);
  return errors;
}

/** The order after its cards are saved. Safe to run again. */
export async function settleScannedOrder(
  db: D1Database, po: ProductionOrderRow, nowIso: string,
): Promise<string[]> {
  const errors: string[] = [];
  const failed = `The order status was not updated for ${po.poNo}. ${AGAIN}`;
  await step(errors, failed, () => refreshCurrentDepartment(db, po.id, nowIso));
  // A card that reads done on an order that stays open is hard to find later
  // (Wei Siang 2026-06-17), so a brief database fault gets three tries.
  let rolledUp: Awaited<ReturnType<typeof recomputePoStatusAndProgress>> | null = null;
  await step(errors, failed, async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        rolledUp = await recomputePoStatusAndProgress(db, po.id);
        return;
      } catch (err) {
        if (attempt === 3) throw err;
      }
    }
  });
  const status = (rolledUp as Awaited<ReturnType<typeof recomputePoStatusAndProgress>> | null)?.after?.status;
  if (status === "COMPLETED") {
    // Finished goods first, so the SO / CO sees them.
    await step(errors, `Finished goods were not recorded for ${po.poNo}. ${AGAIN}`, () =>
      postProductionOrderCompletion(db, po.id));
    await step(errors, failed, () => cascadePoCompletionToSO(db, po.salesOrderId));
    await step(errors, failed, () => cascadePoCompletionToCO(db, po.consignmentOrderId));
  }
  // Each reads the order first and stops when it has no SO / no CO.
  if (po.salesOrderId) await step(errors, failed, () => cascadeUpholsteryToSO(db, po.id));
  if (po.consignmentOrderId) await step(errors, failed, () => cascadeUpholsteryToCO(db, po.id));
  return [...new Set(errors)];
}

/**
 * A worker scans cards again that they finished today: book the labour and
 * materials an interrupted first scan left out. WIP stock is not repeated here,
 * because the status it moved from is no longer known. A step filled from stock
 * stays without labour. The caller runs settleScannedOrder after it. `held` is
 * false when none of the cards is this worker's of today.
 */
export async function bookHeldCards(
  db: D1Database,
  po: ProductionOrderRow,
  p: { workerId: string; dept: string; wipKey?: string | null; jobCardId?: string; today: string },
): Promise<{ held: boolean; errors: string[] }> {
  const errors: string[] = [];
  try {
    const held = await db
      .prepare(
        `SELECT * FROM job_cards
          WHERE productionOrderId = ? AND departmentCode = ? AND status = 'COMPLETED' AND completedDate = ?
            ${p.wipKey ? "AND wipKey = ?" : ""} ${p.jobCardId ? "AND id = ?" : ""}
            AND EXISTS (SELECT 1 FROM piece_pics pp WHERE pp.jobCardId = job_cards.id AND (pp.pic1Id = ? OR pp.pic2Id = ?))`,
      )
      .bind(po.id, p.dept, p.today, ...(p.wipKey ? [p.wipKey] : []), ...(p.jobCardId ? [p.jobCardId] : []), p.workerId, p.workerId)
      .all<JobCardRow>();
    const cards = held.results ?? [];
    if (cards.length === 0) return { held: false, errors };
    const fromStock = await cardsFilledFromSpare(db, cards.map((x) => x.id));
    for (const card of cards) if (!fromStock.has(card.id)) await postCardCosts(db, po, card, errors);
  } catch (err) {
    console.error("[scan-completion] cards could not be checked again", err instanceof Error ? err.message : String(err));
  }
  return { held: true, errors };
}
