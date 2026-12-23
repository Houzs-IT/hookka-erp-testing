// HK-0211 — change an SO's fabric after production has started elsewhere.
// The edit lock (any job card past WAITING) also fires for departments that
// never touch fabric: SO-2611-416 had only Foam done and both lines still
// uncut, yet its fabric could not change. Here the gate is narrower: only job
// cards that carry the fabric (FAB_CUT / FAB_SEW / FIBRE … — the builder bakes
// the code into wipKey / wipCode / wipLabel) must still be WAITING. The swap
// is done in place, never by rebuilding, so finished non-fabric work stays.

export interface FabricSwapJobCard {
  id: string;
  status: string | null;
  departmentName?: string | null;
  departmentCode?: string | null;
  wipKey?: string | null;
  wipCode?: string | null;
  wipLabel?: string | null;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A fabric code bounded by anything that can't be part of a code, so
// BROWNIE-02 never matches inside BROWNIE-021.
const tokenRe = (code: string) => new RegExp(`(?<![A-Za-z0-9-])${esc(code)}(?![A-Za-z0-9-])`, "g");

export function hasFabricToken(text: string | null | undefined, code: string): boolean {
  return !!text && !!code && tokenRe(code).test(text);
}

export function swapFabricToken(text: string | null | undefined, from: string, to: string): string {
  return String(text ?? "").replace(tokenRe(from), to);
}

export const carriesFabric = (jc: FabricSwapJobCard, code: string) =>
  hasFabricToken(jc.wipKey, code) || hasFabricToken(jc.wipCode, code) || hasFabricToken(jc.wipLabel, code);

/** The first fabric-carrying job card that has left WAITING, or null. */
export function fabricWorkStarted(jobCards: FabricSwapJobCard[], code: string): FabricSwapJobCard | null {
  return (
    jobCards.find((jc) => {
      const s = String(jc.status ?? "").toUpperCase();
      return s !== "WAITING" && s !== "CANCELLED" && carriesFabric(jc, code);
    }) ?? null
  );
}

/**
 * The fabric card whose swapped wipKey is already taken by a card outside the
 * swap (a sofa FAB_CUT card is shared per SO + model + fabric), or null. Only
 * keys that carry the old fabric change; a token-free key (FAB_SEW shares
 * "5531-1A(LHF)::0::SOFA_BASE::…" with WOOD_CUT) stays put, so it can't collide.
 */
export function wipKeyCollision(affected: FabricSwapJobCard[], others: FabricSwapJobCard[], from: string, to: string): FabricSwapJobCard | null {
  const taken = new Set(others.map((jc) => jc.wipKey).filter(Boolean));
  return affected.find((jc) => hasFabricToken(jc.wipKey, from) && taken.has(swapFabricToken(jc.wipKey, from, to))) ?? null;
}

/**
 * "New fabric" options for the Change Fabric dialog, one per code (first row
 * wins). /api/fabric-tracking returns one row per raw material, and a few codes
 * have two (ALTA-02, M2402-7, PC151-02 on prod); SearchableSelect keys rows by
 * value, so a duplicate left stale buttons on screen after filtering.
 */
export function fabricSwapOptions(rows: { fabricCode: string; fabricDescription?: string }[]): { value: string; label: string }[] {
  const byCode = new Map<string, { value: string; label: string }>();
  for (const f of rows) {
    if (!f.fabricCode || byCode.has(f.fabricCode)) continue;
    byCode.set(f.fabricCode, { value: f.fabricCode, label: f.fabricDescription ? `${f.fabricCode} - ${f.fabricDescription}` : f.fabricCode });
  }
  return [...byCode.values()];
}
