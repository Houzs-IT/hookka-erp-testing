// BUG-2026-11-23-543: the scan queue reuses a finished read for the same file bytes. A customer-PO
// read that found no item lines must not be reused, or every Retry of that file returns the same
// empty result at once ("No purchase order was found in this file") without reading it again.
// Same rule as posOfRow (src/pages/m/lib/scan-so.ts): keep the two in sync.
export function isReusableRead(kind: string, rawJson: unknown): boolean {
  if (rawJson == null) return false;
  if (kind !== "po") return true;
  let raw = rawJson;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return false; }
  }
  const pos = (raw as { pos?: unknown } | null)?.pos;
  return Array.isArray(pos) && pos.some((p) => Array.isArray((p as { items?: unknown } | null)?.items) && (p as { items: unknown[] }).items.length > 0);
}

/** Start of the error on a file the sweep closed: nobody waits for it, so it is no failure. */
export const NOT_FINISHED = "Not finished: ";

/** A failed row in the phone's list of unfinished scans. */
export function unreadScanWords(error: string | null): string {
  if (error?.startsWith(NOT_FINISHED)) return "Not read yet: the upload was closed too early.";
  return `Could not be read${error ? ` (${error.slice(0, 80)})` : ""}.`;
}
