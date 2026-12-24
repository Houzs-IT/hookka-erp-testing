/** Ids of the job cards POST /bulk-patch reports saved. Results come back in
 *  request order, so only those rows are painted as saved. */
export function savedJcIds(
  patches: { jobCardId?: unknown }[],
  results: { success: boolean }[] | undefined,
): Set<string> {
  return new Set(patches.flatMap((p, i) => (results?.[i]?.success ? [String(p.jobCardId)] : [])));
}
