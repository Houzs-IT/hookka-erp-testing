// Which delivery orders already carry part of a sales order (owner 2026-12-21:
// "这个order 他的其他的东西 都已经送了, set status 那边就直接show 送了的DO").
// Pending Delivery shows them on each row still waiting.

export type SoDo = { doNo: string; status: string };

/** Rows of (salesOrderNo, doNo, status) → one sorted, de-duplicated list per sales order. Cancelled DOs carry nothing. */
export function groupSoDos(rows: readonly { salesOrderNo?: string | null; doNo?: string | null; status?: string | null }[]): Record<string, SoDo[]> {
  const out: Record<string, SoDo[]> = {};
  for (const r of rows) {
    const so = (r.salesOrderNo || "").trim();
    const doNo = (r.doNo || "").trim();
    const status = (r.status || "").toUpperCase();
    if (!so || !doNo || status === "CANCELLED") continue;
    const list = (out[so] ??= []);
    if (!list.some((d) => d.doNo === doNo)) list.push({ doNo, status });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.doNo.localeCompare(b.doNo, undefined, { numeric: true }));
  return out;
}

/** A DRAFT DO has not left yet; every other live status has. */
export function splitSoDos(list: readonly SoDo[] | undefined): { sent: string[]; draft: string[] } {
  const sent: string[] = [];
  const draft: string[] = [];
  for (const d of list ?? []) (d.status === "DRAFT" ? draft : sent).push(d.doNo);
  return { sent, draft };
}
