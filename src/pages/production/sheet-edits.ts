// The production sheet's edits from the keystroke until the server has answered.
// Kept outside the page so the order of events can be tested
// (tests/production-sheet-edits.test.mjs).

export type SheetEdit = {
  poId: string;
  jcId: string;
  patch: Record<string, unknown>;
  // Values before the edit, oldest first. A list, because React fills each one
  // in when it runs the state update, which can be after the edit is staged.
  before: Array<Record<string, unknown>>;
  deptCode: string;
  deptName: string;
  feedback?: { flashKey?: string; successMsg?: string };
  stagedAt: number;
};

/** What a refused save puts back: its own fields, at their oldest value. */
function rollbackOf(edit: SheetEdit): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(edit.patch)) {
    const first = edit.before.find((b) => key in b);
    if (first) out[key] = first[key];
  }
  return out;
}

export function createSheetEdits() {
  const staged = new Map<string, SheetEdit>();
  const sending = new Map<string, SheetEdit>();
  // Saves that go out on their own (rack list, bulk due date), oldest first.
  const direct = new Map<string, Array<Record<string, unknown>>>();
  const savedCount = new Map<string, number>();

  const has = (jcId: string) => staged.has(jcId) || sending.has(jcId) || direct.has(jcId);
  const countSave = (jcId: string) => savedCount.set(jcId, (savedCount.get(jcId) ?? 0) + 1);
  const merge = (older: SheetEdit | undefined, newer: SheetEdit): SheetEdit =>
    older
      ? {
          ...newer,
          patch: { ...older.patch, ...newer.patch },
          before: [...older.before, ...newer.before],
          deptCode: older.deptCode || newer.deptCode,
          deptName: older.deptName || newer.deptName,
          stagedAt: older.stagedAt,
        }
      : newer;

  return {
    /** A value typed and not sent yet. */
    stage(edit: SheetEdit): void {
      staged.set(edit.jcId, merge(staged.get(edit.jcId), edit));
    },
    /** The edits to send now. A card whose save is still running waits, so an
     *  older value can never arrive after a newer one. */
    take(): SheetEdit[] {
      const out = [...staged.values()].filter((e) => !sending.has(e.jcId));
      for (const e of out) {
        staged.delete(e.jcId);
        sending.set(e.jcId, e);
      }
      return out;
    },
    saved(edit: SheetEdit): void {
      sending.delete(edit.jcId);
      countSave(edit.jcId);
    },
    /** No answer: kept, under anything typed since. */
    keep(edit: SheetEdit): void {
      sending.delete(edit.jcId);
      const newer = staged.get(edit.jcId);
      staged.set(edit.jcId, newer ? merge(edit, newer) : edit);
    },
    /** Refused. Returns the values to put back on screen: a field typed again
     *  since keeps the newer value, which now falls back to the older one. */
    refused(edit: SheetEdit): Record<string, unknown> {
      sending.delete(edit.jcId);
      const back = rollbackOf(edit);
      const newer = staged.get(edit.jcId);
      if (!newer) return back;
      staged.set(edit.jcId, { ...newer, before: [...edit.before, ...newer.before] });
      return Object.fromEntries(Object.entries(back).filter(([key]) => !(key in newer.patch)));
    },
    /** A save that goes out on its own. Call the result when it has ended. */
    sendDirect(jcId: string, patch: Record<string, unknown>): (saved: boolean) => void {
      direct.set(jcId, [...(direct.get(jcId) ?? []), patch]);
      return (ok) => {
        const rest = (direct.get(jcId) ?? []).filter((p) => p !== patch);
        if (rest.length > 0) direct.set(jcId, rest);
        else direct.delete(jcId);
        if (ok) countSave(jcId);
      };
    },
    has,
    /** Something is typed or on its way: warn before leaving, do not refetch. */
    busy: (): boolean => staged.size + sending.size + direct.size > 0,
    unsent: (): number => staged.size,
    isSending: (): boolean => sending.size > 0,
    /** How many saves of this card have landed; compare before and after a read. */
    saves: (jcId: string): number => savedCount.get(jcId) ?? 0,
    /** The same for every card, frozen now. */
    savesOf(): (jcId: string) => number {
      const at = new Map(savedCount);
      return (jcId) => at.get(jcId) ?? 0;
    },
    /** The card to show when the server row `fresh` arrives. `savesAtRead` is
     *  saves() from when that read began. */
    onFreshRow<T extends { id: string }>(fresh: T, local: T | undefined, savesAtRead: number): T {
      // A save landed after the read began: this row may be from before it.
      if (local && (savedCount.get(fresh.id) ?? 0) !== savesAtRead) return local;
      if (!has(fresh.id)) return fresh;
      return Object.assign(
        {},
        fresh,
        sending.get(fresh.id)?.patch,
        ...(direct.get(fresh.id) ?? []),
        staged.get(fresh.id)?.patch,
      ) as T;
    },
  };
}
