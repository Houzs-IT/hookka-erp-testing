// ---------------------------------------------------------------------------
// TEMPORARY pair rule — owner 2026-12-26 (voice, SO-2611-282 week):
// on a sofa's back cushion and armrest the SAME person cuts the foam and
// glues it in one motion, and only the Foam Bonding schedule is printed.
// So a FOAM (bonding) scan may first complete the chain's unfinished
// FOAM_CUTTING card — same worker, same instant — and the sequence gate
// then sees it done. Any OTHER unfinished upstream step still refuses.
//
// Scope and the off switch live in kv_config key "scan-rules":
//   { "foamPairAutoComplete": false }            → rule off (no deploy)
//   { "foamPairWipTypes": ["SOFA_CUSHION"] }     → narrower scope
// Defaults below are ON for SOFA_CUSHION + SOFA_ARMREST, per the owner.
// ---------------------------------------------------------------------------

export type ScanRules = {
  foamPairAutoComplete: boolean;
  foamPairWipTypes: string[];
};

const DEFAULTS: ScanRules = {
  foamPairAutoComplete: true,
  foamPairWipTypes: ["SOFA_CUSHION", "SOFA_ARMREST"],
};

export async function readScanRules(db: D1Database): Promise<ScanRules> {
  try {
    const row = await db
      .prepare("SELECT value FROM kv_config WHERE key = ?")
      .bind("scan-rules")
      .first<{ value: string }>();
    if (!row?.value) return DEFAULTS;
    const v = JSON.parse(row.value) as Partial<ScanRules>;
    return {
      foamPairAutoComplete:
        typeof v.foamPairAutoComplete === "boolean" ? v.foamPairAutoComplete : DEFAULTS.foamPairAutoComplete,
      foamPairWipTypes: Array.isArray(v.foamPairWipTypes) && v.foamPairWipTypes.length
        ? v.foamPairWipTypes.map(String)
        : DEFAULTS.foamPairWipTypes,
    };
  } catch {
    return DEFAULTS;
  }
}

type PairCard = {
  id: string;
  departmentCode?: string | null;
  wipKey?: string | null;
  wipType?: string | null;
  status?: string | null;
};

const DONE = new Set(["COMPLETED", "TRANSFERRED", "CANCELLED"]);

/**
 * The FOAM_CUTTING cards a FOAM scan completes alongside itself: same chain
 * (wipKey), scanned card is Foam Bonding on a wip type in scope, cutting not
 * finished. Pure — the caller runs the completions and then the normal gate.
 */
export function foamPairCardsToComplete(
  scanned: PairCard,
  allCards: PairCard[],
  rules: ScanRules,
): PairCard[] {
  if (!rules.foamPairAutoComplete) return [];
  if ((scanned.departmentCode || "") !== "FOAM") return [];
  if (!rules.foamPairWipTypes.includes(scanned.wipType || "")) return [];
  const key = scanned.wipKey || "";
  if (!key) return [];
  return allCards.filter(
    (c) =>
      (c.departmentCode || "") === "FOAM_CUTTING" &&
      (c.wipKey || "") === key &&
      !DONE.has((c.status || "").toUpperCase()),
  );
}
