// The small bar that says a newer version is ready (src/lib/use-version-check.ts). It never blocks:
// the app loads the version by itself at a quiet moment, and "Refresh now" loads it at once.
import { useState } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { couldLose } from "@/lib/busy";
import { savesInFlight } from "@/lib/saves-in-flight";
import { useTimeout } from "@/lib/scheduler";

const LATER_MS = 30 * 60_000;

const ENGLISH = {
  message: "A newer version is ready. It will load by itself when you are free.",
  refresh: "Refresh now",
  later: "Later",
  title: "Refresh now?",
  ask: "Anything typed or picked here and not saved will be lost.",
  stay: "Stay",
};

/** A save on its way is never cut. */
function refreshNow(): void {
  if (savesInFlight() === 0) window.location.reload();
  // eslint-disable-next-line no-restricted-syntax -- ends with the reload, from a tap
  else window.setTimeout(refreshNow, 300);
}

/**
 * `inline` = the bar takes its own room in the page: the phone screens, whose action buttons float above the tabs.
 * `underHeader` = the page already clears the phone's status bar and has its own padding (the worker portal).
 */
export function NewVersionBar({ words = ENGLISH, inline = false, underHeader = false }: { words?: typeof ENGLISH; inline?: boolean; underHeader?: boolean }) {
  const { confirm } = useConfirm();
  const [hidden, setHidden] = useState(false);
  useTimeout(() => setHidden(false), hidden ? LATER_MS : null);
  if (hidden) return null;

  const refresh = async () => {
    if (couldLose() && !(await confirm({ title: words.title, message: words.ask, confirmLabel: words.refresh, cancelLabel: words.stay, danger: true }))) return;
    refreshNow();
  };

  const inPage = underHeader ? "mb-3" : "mx-3 mb-2 mt-[calc(0.5rem+env(safe-area-inset-top))]";

  return (
    <div
      role="status"
      className={`${inline ? inPage : "fixed inset-x-3 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-40 mx-auto max-w-md shadow-lg md:bottom-4"} flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md border border-[#D8D2CC] bg-white px-3 py-2 text-sm text-[#1F1D1B] print:hidden`}
      data-new-version-bar
    >
      <span className="min-w-0 flex-1 basis-48">{words.message}</span>
      <span className="flex gap-2">
        <button type="button" onClick={() => setHidden(true)} className="min-h-11 rounded-md px-3 text-[#5A5550] md:min-h-8">
          {words.later}
        </button>
        <button type="button" onClick={() => void refresh()} className="min-h-11 rounded-md bg-[#6B5C32] px-3 font-medium text-white md:min-h-8">
          {words.refresh}
        </button>
      </span>
    </div>
  );
}
