// ---------------------------------------------------------------------------
// branch-upstream — which cards inside ONE BOM branch feed which.
//
// A branch is stored flat: `bom-wip-breakdown.ts` gives every node under the
// same first-level child one `branchKey` and numbers its steps in a single
// line. For the sofa foam branch that line reads
//
//   WOOD_CUT → FRAMING → WEBBING → FOAM_CUTTING → FOAM
//
// but the BOM tree says Foam Bonding has TWO children:
//
//   FOAM ← WEBBING ← FRAMING ← WOOD_CUT
//   FOAM ← FOAM_CUTTING
//
// Foam is cut first and never waits for Webbing (owner 2026-12-23: 「不用等，
// foam cutting 是先切的」). Read as one line, starting Foam Cutting took the
// Webbing stock and Foam Bonding then took only the cut foam.
//
// So a side-start step has nothing upstream, is skipped when the main line
// looks for its previous / next step, and is taken by the step after it
// TOGETHER with the main line's own previous step. Everything that reads the
// order inside a branch (stock out, stock back, the lock, the expected
// balance, the skip report) must read it from here so they cannot disagree.
// It works off the cards already on the orders: nothing has to be rebuilt.
// ---------------------------------------------------------------------------

type BranchCard = {
  id: string;
  departmentCode?: string | null;
  sequence?: number | null;
  wipKey?: string | null;
  branchKey?: string | null;
};

/** Steps that start from raw material beside the main line of their branch. */
const SIDE_START_DEPARTMENTS: ReadonlySet<string> = new Set(["FOAM_CUTTING"]);
/** The same steps for `UPPER(department_code) IN (...)`. */
export const SIDE_START_SQL = [...SIDE_START_DEPARTMENTS].map((d) => `'${d}'`).join(", ");

const seqOf = (c: { sequence?: number | null }): number => Number(c.sequence ?? 0) || 0;

export function isSideStart(card: { departmentCode?: string | null }): boolean {
  return SIDE_START_DEPARTMENTS.has(String(card.departmentCode ?? "").toUpperCase());
}

/**
 * `cards` with Foam Cutting and Foam Bonding placed after the Webbing of their
 * OWN branch, where the BOM tree has them. A wipType without its own chain in
 * bom-wip-breakdown.ts (Sandback) was numbered foam first, frame after, so its
 * Framing looked like it needed Foam Bonding (BUG-2026-12-23-849). Every other
 * card keeps its number: a headboard's foam and frame are separate branches.
 */
export function inBranchOrder<T extends Omit<BranchCard, "id">>(cards: T[]): T[] {
  const key = (c: Omit<BranchCard, "id">) => `${c.wipKey ?? ""}|${c.branchKey ?? ""}`;
  const dept = (c: Omit<BranchCard, "id">) => String(c.departmentCode ?? "").toUpperCase();
  const webbing = new Map<string, number>();
  for (const c of cards) {
    if (dept(c) === "WEBBING" && c.branchKey) webbing.set(key(c), Math.max(webbing.get(key(c)) ?? 0, seqOf(c)));
  }
  if (webbing.size === 0) return cards;
  return cards.map((c) => {
    const shift = dept(c) === "FOAM_CUTTING" ? 0.4 : dept(c) === "FOAM" ? 0.5 : 0;
    const after = webbing.get(key(c));
    return shift && after !== undefined && seqOf(c) < after ? { ...c, sequence: after + shift } : c;
  });
}

/** The last main-line card of `cards`, then every side-start card after it. */
function feedersOf<T extends BranchCard>(cards: T[]): T[] {
  let main: T | null = null;
  for (const c of cards) {
    if (!isSideStart(c) && (!main || seqOf(c) > seqOf(main))) main = c;
  }
  const floor = main ? seqOf(main) : -Infinity;
  const side = cards.filter((c) => isSideStart(c) && seqOf(c) > floor);
  return main ? [main, ...side] : side;
}

/** The cards in `card`'s own (wipKey, branchKey) that it draws from directly. */
export function directUpstreamInBranch<T extends BranchCard>(self: BranchCard, cards: T[]): T[] {
  if (isSideStart(self)) return [];
  const all = inBranchOrder(cards);
  const card = all.find((c) => c.id === self.id) ?? self;
  return feedersOf(
    all.filter(
      (c) =>
        c.id !== card.id &&
        c.wipKey === card.wipKey &&
        (c.branchKey ?? "") === (card.branchKey ?? "") &&
        seqOf(c) < seqOf(card),
    ),
  );
}

/** What a convergence step (Upholstery) draws from: the end of every branch
 *  below it in the same wipKey. */
export function branchEndsBelow<T extends BranchCard>(card: BranchCard, cards: T[]): T[] {
  const all = inBranchOrder(cards);
  const byBranch = new Map<string, T[]>();
  for (const c of all) {
    if (c.id === card.id || c.wipKey !== card.wipKey || seqOf(c) >= seqOf(card)) continue;
    const bk = c.branchKey ?? "";
    byBranch.set(bk, [...(byBranch.get(bk) ?? []), c]);
  }
  return [...byBranch.values()].flatMap((cards) => feedersOf(cards));
}
