// ---------------------------------------------------------------------------
// blocker-parts — WHICH piece a locked step waits for, not only the department.
//
// Owner 2026-12-26, an Upholstery scan refused on the floor: 「可以显示是什么
// code 没有scan？ wip 不懂是arm base 还是什么」. The lock knows the card it waits
// for; this puts the part, the code on its sticker and the order number next to
// the department, so the person can go and find that piece.
// ---------------------------------------------------------------------------
import type { SequenceBlocker } from "./sequence-lock";
import { partFromWipKey } from "./spare-wip";

/** What a name is read from: the card, and the order it is on. */
export type BlockerCard = {
  wipKey?: string | null;
  wipLabel?: string | null;
  wipCode?: string | null;
  productCode?: string | null;
  orderId?: string | null;
  orderNo?: string | null;
};

/** Parts whose code holds only the model or the fabric are called by their kind. */
const KIND_NAMES: Record<string, string> = {
  SOFA_BASE: "Base",
  SOFA_CUSHION: "Cushion",
  SOFA_ARMREST: "Armrest",
  SOFA_HEADREST: "Headrest",
  DIVAN: "Divan",
  HEADBOARD: "Headboard",
};

/** The department at the end of a label: "5536 -Left Arm (Webbing)", `8" Divan- 6FT Foam`. */
const DEPT_TAIL = /\s*\|?\s*(?:\((?:WC|WD|FC|FS|FOAMCUT|FOAM|FRAME|WEBBING|FIBRE)\)|\b(?:FOAM|FRAME|WEBBING|FIBRE))\s*$/i;

/** One card's part and code in words. The merged Fab Cut card is no single part. */
export function describeBlocker(card: BlockerCard): { part?: string; code?: string } {
  const label = String(card.wipLabel || card.wipCode || "").trim();
  const code = label.replace(DEPT_TAIL, "").trim() || label;
  const found = partFromWipKey(card.wipKey, String(card.productCode ?? "").split("-")[0]);
  const name = found?.partName.replace(DEPT_TAIL, "").trim() ?? "";
  const part = !found
    ? ""
    : name === "HB"
      ? KIND_NAMES.HEADBOARD
      : name && name !== "Main"
        ? name
        : /^\d/.test(found.productCode) && !/PILLOW|BOLSTER/i.test(found.productCode)
          ? (KIND_NAMES[found.wipType] ?? "")
          : found.productCode; // a pillow is its own name, "5543-LONG PILLOW" too
  return { ...(part ? { part } : {}), ...(code ? { code } : {}) };
}

/**
 * The open steps with their part, code and order. The steps of one piece all get
 * the same code, the shortest one: a sewn arm is "5530 -Right Arm KN390-1" on its
 * sticker and "5530 -Right Arm" everywhere else, and it is one arm.
 */
export function namedBlockers(
  blockers: SequenceBlocker[],
  cardOf: (id: string) => BlockerCard | undefined,
  ownOrderId: string,
): SequenceBlocker[] {
  const pieceOf = (card: BlockerCard) => `${card.orderId}|${card.wipKey}`;
  const codes = new Map<string, string>();
  const named = blockers.map((b) => {
    const card = cardOf(b.id);
    if (!card) return { b, piece: "" };
    const { part, code } = describeBlocker(card);
    const piece = pieceOf(card);
    const have = codes.get(piece);
    if (code && (have === undefined || code.length < have.length)) codes.set(piece, code);
    return { b, piece, part, orderNo: card.orderNo || undefined, elsewhere: !!card.orderId && card.orderId !== ownOrderId };
  });
  return named.map(({ b, piece, part, orderNo, elsewhere }) => {
    const code = codes.get(piece);
    return {
      ...b,
      ...(part ? { part } : {}),
      ...(code ? { code } : {}),
      ...(orderNo ? { orderNo } : {}),
      ...(elsewhere ? { elsewhere } : {}),
    };
  });
}

/** The same, read from the database. Only a refusal pays for this query, and a
 *  refusal without the names is still a refusal: a failed read changes nothing. */
export async function nameBlockers(
  db: D1Database,
  blockers: SequenceBlocker[],
  ownOrderId: string,
): Promise<SequenceBlocker[]> {
  if (blockers.length === 0) return blockers;
  try {
    const res = await db
      .prepare(
        `SELECT jc.id, jc.wipKey, jc.wipLabel, jc.wipCode, jc.productionOrderId, po.poNo, po.productCode
           FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
          WHERE jc.id IN (${blockers.map(() => "?").join(", ")})`,
      )
      .bind(...blockers.map((b) => b.id))
      .all<BlockerCard & { id: string; productionOrderId: string; poNo: string | null }>();
    const cards = new Map(
      (res.results ?? []).map((r) => [r.id, { ...r, orderId: r.productionOrderId, orderNo: r.poNo }]),
    );
    return namedBlockers(blockers, (id) => cards.get(id), ownOrderId);
  } catch (e) {
    console.warn("[sequence-lock] the open steps could not be named:", e);
    return blockers;
  }
}
