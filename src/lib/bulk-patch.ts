// POST /api/production-orders/bulk-patch takes at most BULK_PATCH_MAX rows,
// because each row is one more sub-request and the browser gives up on a request
// after 30 s. A bigger selection goes as several requests, one after another, so
// the order of the rows (earlier step first) still holds.
export const BULK_PATCH_MAX = 50;

export type BulkPatchResult = {
  jobCardId?: string;
  success: boolean;
  error?: string;
  code?: string;
  blockedBy?: unknown;
  canSelfUnlock?: boolean;
};
type Body = { results?: BulkPatchResult[]; error?: string; missingPermission?: string };
type Toast = { info: (message: string) => void; error: (message: string) => void };

/**
 * `j.results` has one entry per patch, in order. When a later batch fails, the
 * run stops there: `res.ok` stays true (earlier rows did save) and the rows that
 * did not are marked failed.
 */
export async function bulkPatch(
  patches: Array<Record<string, unknown>>,
  toast: Toast,
): Promise<{ res: { ok: boolean; status: number }; j: Body }> {
  const total = patches.length;
  const results: BulkPatchResult[] = [];
  for (let start = 0; start < total; start += BULK_PATCH_MAX) {
    const batch = patches.slice(start, start + BULK_PATCH_MAX);
    if (total > BULK_PATCH_MAX) {
      toast.info(`Saving rows ${start + 1}–${start + batch.length} of ${total}. Keep this page open.`);
    }
    let reason: string;
    try {
      const res = await fetch("/api/production-orders/bulk-patch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patches: batch }),
        credentials: "include",
      });
      const j = (await res.json()) as Body;
      if (res.ok) {
        results.push(...batch.map((_, i) => j.results?.[i] ?? { success: false, error: "no result from server" }));
        continue;
      }
      // Refused before anything was written: the caller's own message is right.
      if (total <= BULK_PATCH_MAX || (start === 0 && res.status < 500)) return { res, j };
      reason = j.error ?? `error ${res.status}`;
    } catch (err) {
      if (total <= BULK_PATCH_MAX) throw err;
      reason = err instanceof Error ? err.message : String(err);
    }
    const unsent = total - start - batch.length;
    toast.error(
      `Save stopped (${reason}): ${results.filter((r) => r.success).length} saved, ` +
        `${batch.length} may or may not have saved, ${unsent} not sent. Refresh, check, and apply again.`,
    );
    for (let i = start; i < total; i++) {
      const error = i < start + batch.length ? `may or may not have saved (${reason})` : "not sent";
      results.push({ jobCardId: String(patches[i].jobCardId), success: false, error });
    }
    break;
  }
  return { res: { ok: true, status: 200 }, j: { results } };
}
