// Multi-select on the AI approvals list (owner 2026-12-19: "multiselect approve
// 和 select all"). Only the person's own waiting changes they may approve can
// be ticked: never a colleague's (delegated) change, never a blocked one.
// The server still decides each id one by one (claim, re-read, run, audit).

type Row = { id: string; state: string; forOwner?: unknown; blocked?: string };

/** The server takes at most this many ids per bulk call (routes/mcp-admin.ts). */
export const BULK_MAX = 50;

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

/** Ids in list order, split into server-sized batches. */
export function batches(ids: readonly string[], size = BULK_MAX): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}
