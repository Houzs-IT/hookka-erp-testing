// Pure mapping from the stage-targets read to a state (no React, no "@/" imports, so a test can load it).
import type { StageTargets } from "../../../../lib/service-case-sla";

export const STAGE_TARGETS_URL = "/api/service-cases/stage-targets";
export type StageTargetsState =
  | { status: "loading"; targets: null }
  | { status: "unavailable"; targets: null }
  | { status: "ready"; targets: StageTargets };

/** Overdue exists only when the targets were really read. A failed read is "unavailable" — never a guessed day count. */
export function stageTargetsState(resp: { data?: { targets?: unknown } } | null, loading: boolean, failed: boolean): StageTargetsState {
  const raw = resp?.data?.targets;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return { status: "ready", targets: raw as StageTargets };
  if (loading && !failed) return { status: "loading", targets: null };
  return { status: "unavailable", targets: null };
}
