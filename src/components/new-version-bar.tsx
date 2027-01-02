// The small card that says a newer version is ready (src/lib/use-version-check.ts). It never blocks:
// the app loads the version by itself at a quiet moment, and "Update now" loads it at once.
// It sits above the bottom tabs and tells the page how tall it is (--update-card-h), so the page
// and its docked buttons keep clear of it.
import { useEffect, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { couldLose } from "@/lib/busy";
import { savesInFlight } from "@/lib/saves-in-flight";
import { useTimeout } from "@/lib/scheduler";

const LATER_MS = 30 * 60_000;

const ENGLISH = {
  message: "Update ready",
  refresh: "Update now",
  later: "Later",
  title: "Update now?",
  ask: "Anything typed or picked here and not saved will be lost.",
  stay: "Stay",
};

/** A save on its way is never cut. */
function refreshNow(): void {
  if (savesInFlight() === 0) window.location.reload();
  // eslint-disable-next-line no-restricted-syntax -- ends with the reload, from a tap
  else window.setTimeout(refreshNow, 300);
}

/** Where the card rests: above whatever is at the bottom of that screen. */
const PLACES = {
  // The computer pages: a phone showing them has its own bottom tabs, about 5rem high.
  office: "bottom-[calc(5rem+env(safe-area-inset-bottom))] md:bottom-4",
  phoneApp: "bottom-[calc(var(--m-tabbar-bottom)+var(--m-tabbar-h)+8px)]",
  tabletApp: "bottom-[calc(1rem+env(safe-area-inset-bottom))]",
  worker: "bottom-[calc(var(--worker-tabs-h,57px)+8px)]",
} as const;
/** The card's own gap below it, which nothing else there already leaves: a tablet has no tabs. */
const roomFor = (height: number, place: keyof typeof PLACES) =>
  !height ? "0px" : place === "tabletApp" ? `calc(${height + 24}px + env(safe-area-inset-bottom, 0px))` : `${height + 8}px`;

export function NewVersionBar({ words = ENGLISH, place = "office" }: { words?: typeof ENGLISH; place?: keyof typeof PLACES }) {
  const { confirm } = useConfirm();
  const [hidden, setHidden] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  useTimeout(() => setHidden(false), hidden ? LATER_MS : null);

  useEffect(() => {
    const el = card.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement.style;
    const watch = new ResizeObserver(() => root.setProperty("--update-card-h", roomFor(el.offsetHeight, place)));
    watch.observe(el);
    return () => {
      watch.disconnect();
      root.removeProperty("--update-card-h");
    };
  }, [hidden, place]);

  if (hidden) return null;

  const refresh = async () => {
    if (couldLose() && !(await confirm({ title: words.title, message: words.ask, confirmLabel: words.refresh, cancelLabel: words.stay, danger: true }))) return;
    refreshNow();
  };

  return (
    <div
      ref={card}
      role="status"
      // While a phone's keyboard is up the card steps aside, so it lies over no field.
      className={`fixed inset-x-3 ${PLACES[place]} z-40 mx-auto flex max-w-sm flex-wrap items-center gap-2 rounded-2xl border border-[#E2DDD8] bg-white p-2 text-[#1F1D1B] shadow-lg print:hidden max-md:[body:has(input:not([type=checkbox],[type=radio]):focus,textarea:focus)_&]:hidden`}
      data-new-version-bar
    >
      {/* Long words or very large text: the button goes to its own line, and the words stay whole. */}
      <span className="flex flex-auto items-center gap-2">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#6B5C32]/10 text-[#6B5C32] max-[359px]:hidden" aria-hidden="true">
          <RefreshCw className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-auto px-1 text-[15px] font-bold leading-snug">{words.message}</span>
      </span>
      <span className="ml-auto flex items-center gap-2">
        <button type="button" onClick={() => void refresh()} className="min-h-11 rounded-xl bg-[#6B5C32]/10 px-3 text-sm font-semibold text-[#4D4224] max-[359px]:px-2">
          {words.refresh}
        </button>
        <button type="button" onClick={() => setHidden(true)} aria-label={words.later} title={words.later} className="flex h-11 w-9 shrink-0 items-center justify-center rounded-xl text-[#5A5550]">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
