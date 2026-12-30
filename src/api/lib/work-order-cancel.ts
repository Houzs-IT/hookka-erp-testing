// Cancelling the extra (stock) pieces of a Production Order document. The steps
// that are finished already go into spare WIP; nothing else is kept.
import type { Context } from "hono";
import type { Env } from "../worker";
import { emitAudits } from "./audit";
import { freshReads } from "./db-reads";
import { DEAD_STOCK_LOCKED, deadStockOrdersAmong } from "./dead-stock-marks";
import { isPieceMoved, PIECE_MOVED } from "./order-pieces";
import { settleOrders } from "./order-pieces-out";
import { offerStockToOrders, spareActor } from "./spare-wip-hooks";
import { describeReturn, planSpareReturn } from "./spare-wip-store";
import { marks } from "./sql-values";
import { getOrgId } from "./tenant";
import { isWipDone } from "./wip-expected";
import { cancelIntoSpare, finishedSteps } from "./work-order-stock";
import { abortIf, col, str, type Row } from "./work-order-tables";

// Each finished branch is one spare line, and one save takes 300 lines.
const PIECES_PER_SAVE = 50;

type Cancelled = { ok: true; pieces: { id: string; cards: number; spareNotes: string[] }[] } | { ok: false; error: string };

/** Cancel these pieces together: all of a save or none of it. A piece that is
 *  finished or cancelled already is left out. */
export async function cancelExtraPieces(c: Context<Env>, poIds: string[], reason: string): Promise<Cancelled> {
  const done: Extract<Cancelled, { ok: true }> = { ok: true, pieces: [] };
  for (let i = 0; i < poIds.length; i += PIECES_PER_SAVE) {
    const saved = await cancelTogether(c, poIds.slice(i, i + PIECES_PER_SAVE), reason);
    if (!saved.ok) return saved;
    done.pieces.push(...saved.pieces);
  }
  return done;
}

/** Of the notes about waiting orders (describeAllocation), the ones about the
 *  steps this piece gave back. A note that names no step goes to every giver. */
export function offerNotesOf(own: string[], all: string[], notes: string[]): string[] {
  const about = (codes: string[], note: string) => codes.some((code) => note.toLowerCase().includes(`spare ${code} `.toLowerCase()));
  return own.length === 0 ? [] : notes.filter((note) => about(own, note) || !about(all, note));
}

async function cancelTogether(c: Context<Env>, asked: string[], reason: string): Promise<Cancelled> {
  const db = freshReads(c.var.DB);
  const orgId = getOrgId(c);
  const res = await db
    .prepare(`SELECT id, status, sales_order_id FROM production_orders WHERE id IN (${marks(asked)}) AND status NOT IN ('COMPLETED', 'CANCELLED')`)
    .bind(...asked)
    .all<Row>();
  const pieces = (res.results ?? []).map((r) => ({ id: str(r.id), from: str(r.status), soId: str(col(r, "sales_order_id")) }));
  if (pieces.length === 0) return { ok: true, pieces: [] };
  const ids = pieces.map((p) => p.id);
  if ((await deadStockOrdersAmong(db, ids)).size > 0) return { ok: false, error: DEAD_STOCK_LOCKED.error };

  const actor = await spareActor(c, db);
  const [back, cardRes] = await Promise.all([
    planSpareReturn(db, orgId, { poIds: ids }, "Production order cancelled", actor),
    db.prepare(`SELECT id, production_order_id, status FROM job_cards WHERE production_order_id IN (${marks(ids)})`).bind(...ids).all<Row>(),
  ]);
  const steps = await finishedSteps(db, orgId, ids, back.cardIds);
  const taken = (cardRes.results ?? [])
    .filter((r) => back.cardIds.includes(str(r.id)) || !(isWipDone(str(r.status)) || str(r.status) === "CANCELLED"))
    .map((r) => str(col(r, "production_order_id")));

  const now = new Date().toISOString();
  const statements = [
    // Somebody else may have cancelled one of them since it was read: its
    // finished steps may not go into stock twice. Two at the same moment take
    // turns: the spare save holds the adjustment number lock (docNoGuardStatements).
    abortIf(db, `EXISTS (SELECT 1 FROM production_orders WHERE id IN (${marks(ids)}) AND status IN ('COMPLETED', 'CANCELLED'))`, ids),
    ...back.statements,
    db
      .prepare(`UPDATE production_orders SET pre_cancel_status = status, status = 'CANCELLED', updated_at = ? WHERE id IN (${marks(ids)})`)
      .bind(now, ...ids),
    db
      .prepare(
        `UPDATE job_cards SET pre_cancel_status = status, status = 'CANCELLED', updated_at = ?
          WHERE production_order_id IN (${marks(ids)}) AND status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')`,
      )
      .bind(now, ...ids),
  ];
  try {
    if (steps.length > 0) {
      const saved = await cancelIntoSpare(db, orgId, steps, actor, statements);
      if (!saved.ok) return saved;
    } else {
      await db.batch(statements);
    }
  } catch (e) {
    if (isPieceMoved(e)) return { ok: false, error: PIECE_MOVED };
    throw e;
  }

  // The last piece in the factory of an order may be among them.
  try {
    await settleOrders(db, [...new Set(pieces.map((p) => p.soId).filter(Boolean))]);
  } catch (e) {
    console.error("[order-pieces-out] the production orders are saved, the sales orders were not looked at", e);
  }
  const codes = [...back.returned.map((r) => r.wipCode), ...steps.map((s) => s.spec.wipCode)];
  const offered = await offerStockToOrders(c, { codes: [...new Set(codes)], notTo: ids });
  const own = (p: { id: string }) => [
    ...back.returned.filter((r) => r.poId === p.id).map((r) => r.wipCode),
    ...steps.filter((s) => s.poId === p.id).map((s) => s.spec.wipCode),
  ];
  const cancelled = pieces.map((p) => ({
    ...p,
    cards: taken.filter((id) => id === p.id).length,
    spareNotes: [
      ...describeReturn({ ...back, returned: back.returned.filter((r) => r.poId === p.id), notReturned: back.notReturned.filter((r) => r.poId === p.id) }),
      ...steps.filter((s) => s.poId === p.id).map((s) => `Put into spare: ${s.spec.wipCode} x${s.qty}.`),
      ...offerNotesOf(own(p), codes, offered),
    ],
  }));
  await emitAudits(c, cancelled.map((p) => ({
    resource: "production-orders", resourceId: p.id, action: "cancel",
    before: { status: p.from },
    after: { status: "CANCELLED", reason, jcCascadeCount: p.cards, ...(p.spareNotes.length > 0 ? { spareNotes: p.spareNotes } : {}) },
  })));
  return { ok: true, pieces: cancelled };
}
