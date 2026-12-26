// 8-second watchdog under the worker pages' "Loading…" states — owner
// 2026-12-26 stuck-board: floor phones sat on a blank loading line 15s+
// with nothing to tap. Past 8s the wait gets words and a Retry button;
// Retry re-runs the page's own loader (never a full reload, which would
// re-download the shell over the same weak wifi).
import { useState } from "react";
import { useTimeout } from "@/lib/scheduler";

export function WorkerSlowLoad({ loading, onRetry, t }: {
  loading: boolean;
  onRetry: () => void;
  t: (id: string) => string;
}) {
  const [slow, setSlow] = useState(false);
  // Render-phase adjust (the react.dev "adjusting state when props change"
  // shape): a fresh load starts the 8s wait over.
  const [prevLoading, setPrevLoading] = useState(loading);
  if (loading !== prevLoading) {
    setPrevLoading(loading);
    if (loading) setSlow(false);
  }
  useTimeout(() => setSlow(true), loading ? 8_000 : null);
  if (!loading) return null;
  return (
    <div className="pt-8 text-center text-[#5A5550]">
      <div>{t("common.loading")}</div>
      {slow && (
        <div className="mt-4 space-y-3">
          <div>{t("load.slow")}</div>
          <button
            type="button"
            className="rounded-xl border border-[#C9C2B8] bg-white px-5 py-2.5 text-[#3E3A35] active:scale-95"
            onClick={onRetry}
          >
            {t("load.retry")}
          </button>
        </div>
      )}
    </div>
  );
}
