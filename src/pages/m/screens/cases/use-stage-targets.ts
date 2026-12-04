// Official stage targets (GET /api/service-cases/stage-targets, the same read the desktop list makes).
import { useMemo } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { STAGE_TARGETS_URL, stageTargetsState, type StageTargetsState } from "./stage-targets-state";

export type { StageTargetsState };

export function useStageTargets(): StageTargetsState {
  const { data, loading, error } = useCachedJson<{ data?: { targets?: unknown } }>(STAGE_TARGETS_URL);
  return useMemo(() => stageTargetsState(data, loading, !!error), [data, loading, error]);
}
