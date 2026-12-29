// Multi-select on the AI approvals list (owner 2026-12-19: "multiselect approve
// 和 select all"). Only the person's own waiting changes they may approve can
// be ticked: never a colleague's (delegated) change, never a blocked one.
// The server still decides each id one by one (claim, re-read, run, audit).

type Row = { id: string; state: string; forOwner?: unknown; blocked?: string };

/** Ids that may be ticked, in list order. */
export function selectableIds(rows: readonly Row[]): string[] {
  return rows.filter((r) => r.state === "waiting" && !r.forOwner && !r.blocked).map((r) => r.id);
}

/** Tick or untick one id. */
export function toggleOne(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Select all: ticks every selectable id; when they are all ticked already, clears. */
export function toggleAll(selected: ReadonlySet<string>, selectable: readonly string[]): Set<string> {
  const all = selectable.length > 0 && selectable.every((id) => selected.has(id));
  return all ? new Set() : new Set(selectable);
}

/** Drops ticks on rows that are no longer selectable (approved, expired, gone). Same set back when nothing changed. */
export function pruneSelection(selected: ReadonlySet<string>, selectable: readonly string[]): ReadonlySet<string> {
  const keep = new Set(selectable);
  if ([...selected].every((id) => keep.has(id))) return selected;
  return new Set([...selected].filter((id) => keep.has(id)));
}

/** "all" | "some" | "none" ticked, for the Select all box (some = indeterminate). */
export function selectAllState(selected: ReadonlySet<string>, selectable: readonly string[]): "all" | "some" | "none" {
  const n = selectable.filter((id) => selected.has(id)).length;
  return n === 0 ? "none" : n === selectable.length ? "all" : "some";
}

/**
 * The order in which several changes are approved: as they were asked for, oldest first. The list shows the
 * newest first, and going down it completed Upholstery before the Foam Bonding it waits for (27 Dec 2026).
 */
export function approveOrder(ids: readonly string[], rows: readonly { id: string; waitingSince: string }[]): string[] {
  const at = new Map(rows.map((r) => [r.id, Date.parse(r.waitingSince) || 0]));
  return [...ids].sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0));
}

/**
 * Runs each id, then again the ones that wait for an earlier step, as long as a round saved something:
 * the step they waited for may be in the same list. The answers come back in the order of `ids`.
 */
export async function runInOrder<R extends { ok: boolean; waits?: boolean }>(ids: readonly string[], run: (id: string) => Promise<R>): Promise<R[]> {
  const got = new Map<string, R>();
  for (let left = [...ids]; left.length; ) {
    let saved = false;
    for (const id of left) {
      const r = await run(id);
      got.set(id, r);
      saved ||= r.ok;
    }
    const waits = left.filter((id) => got.get(id)?.waits);
    if (!saved) break;
    left = waits;
  }
  return ids.flatMap((id) => got.get(id) ?? []);
}

/** Changes of the person's own that Retry can prepare again (expired or not saved), for ticking several. */
export function retryableIds(rows: readonly { id: string; retryable?: boolean; forOwner?: unknown }[]): string[] {
  return rows.filter((r) => r.retryable && !r.forOwner).map((r) => r.id);
}

/** The Super Admin's Everyone view: other people's waiting changes; their own is decided in Mine. */
export function stoppableIds(rows: readonly { id: string; state: string; mine?: boolean }[]): string[] {
  return rows.filter((r) => r.state === "waiting" && !r.mine).map((r) => r.id);
}

/** Select all of what a search shows: ticks outside it stay. All of it ticked already: takes those ticks away. */
export function toggleShown(selected: ReadonlySet<string>, shown: readonly string[]): Set<string> {
  const all = shown.length > 0 && shown.every((id) => selected.has(id));
  const next = new Set(selected);
  for (const id of shown) if (all) next.delete(id); else next.add(id);
  return next;
}
