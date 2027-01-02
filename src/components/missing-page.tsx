// What a person sees when a page file did not arrive (src/lib/missing-file.ts).
import React from "react";
import { Link, useLocation } from "react-router-dom";
import { CloudOff } from "lucide-react";
import { SheetButton } from "@/components/ui/task-sheet";
import { pushEscape } from "@/lib/escape-stack";
import { fileIn, isQuiet, lookForPage, reloadByHand, type Missing } from "@/lib/missing-file";
import { useInterval, useTimeout } from "@/lib/scheduler";

/** To the home of the app the person is in. The phone's home itself may be what failed: its menu then. */
export function WayOut({ quiet = false }: { quiet?: boolean }) {
  const { pathname } = useLocation();
  const home = /^\/(worker|m)(?=\/|$)/.exec(pathname)?.[0] ?? "/dashboard";
  const menu = pathname.replace(/\/$/, "") === "/m";
  return (
    <Link
      to={menu ? "/m/more" : home}
      className={`inline-flex items-center justify-center gap-2 text-[#1F1D1B] hover:bg-[#F0ECE9] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] ${
        quiet ? "min-h-11 w-full rounded-2xl px-4 py-2 text-center text-base font-semibold" : "h-10 px-5 rounded-md text-sm font-medium border border-[#E2DDD8] bg-white"
      }`}
    >
      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M2.25 12l8.954-8.955c.44-.439 1.152-.439 1.591 0L21.75 12M4.5 9.75v10.125c0 .621.504 1.125 1.125 1.125H9.75v-4.875c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21h4.125c.621 0 1.125-.504 1.125-1.125V9.75M8.25 21h8.25"
        />
      </svg>
      {menu ? "Open Menu" : "Go Home"}
    </Link>
  );
}

const SAY: Record<Missing | "stuck" | "reloading", string> = {
  reloading: "One moment, opening this page",
  weak: "The signal is weak, so this page has not arrived yet. It opens by itself as soon as it does.",
  gone: "This page is being updated. It opens by itself when it is ready.",
  stuck: "This page did not open. Check the signal and tap Try Again.",
};
/** Pauses between the looks; the last one repeats. */
const LOOK_AGAIN_MS = [1_000, 2_000, 4_000, 8_000];

/** Stands in for a page whose file did not arrive, and opens it when the file is there. */
export function MissingPage({ error }: { error: unknown }) {
  const [state, setState] = React.useState<keyof typeof SAY>("reloading");
  const [looks, setLooks] = React.useState(0);
  const showing = React.useRef(false);
  const looking = React.useRef(false);
  const tapped = React.useRef(false);

  const look = React.useCallback(async () => {
    if (looking.current || tapped.current) return;
    looking.current = true;
    const found = await lookForPage(error, () => showing.current && !tapped.current).catch(() => "stuck" as const);
    looking.current = false;
    if (!showing.current || tapped.current) return;
    setState(found);
    setLooks((n) => n + 1);
  }, [error]);

  React.useEffect(() => {
    showing.current = true;
    void look();
    window.addEventListener("online", look);
    return () => {
      showing.current = false;
      window.removeEventListener("online", look);
    };
  }, [look]);
  // Runs from the start: a look that is still under way, or a tap, only makes it skip a turn.
  useInterval(() => void look(), LOOK_AGAIN_MS[Math.min(looks, LOOK_AGAIN_MS.length - 1)]);
  // A file that neither comes nor fails.
  useTimeout(() => setState("weak"), state === "reloading" ? 8_000 : null);

  const tryAgain = async () => {
    setState("reloading");
    if (tapped.current) return;
    tapped.current = true;
    // The files are there and a reload did not help: the saved copy of the app may be damaged.
    const fresh = state === "stuck" && fileIn(error) !== "";
    if (!(await reloadByHand(error, () => showing.current, fresh).catch(() => false))) setState("weak");
    tapped.current = false;
  };

  return (
    <div role="status" className="min-h-[60vh] flex flex-col items-center justify-center gap-5 p-6 bg-[#FAF9F7]">
      <div className="h-9 w-9 animate-spin rounded-full border-[3px] border-[#E2DDD8] border-t-[#6B5C32]" />
      <p className="max-w-sm text-center text-sm leading-relaxed text-[#5A5550]">{SAY[state]}</p>
      <div className="flex flex-col sm:flex-row gap-3 justify-center">
        <button
          onClick={() => void tryAgain()}
          className="inline-flex items-center justify-center h-10 px-5 rounded-md text-sm font-medium bg-[#1F1D1B] text-white hover:bg-[#1F1D1B]/90 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32]"
        >
          Try Again
        </button>
        <WayOut />
      </div>
    </div>
  );
}

const address = () => location.pathname + location.search;

/**
 * Something tapped (a PDF or Excel button) whose file did not come. Never reloads unasked: a form
 * may be half typed. Its own dialog, not useConfirm: that one drops a question while another is open.
 */
export function DidNotLoad() {
  const [step, setStep] = React.useState<"ask" | "waiting" | "silent" | null>(null);
  const failed = React.useRef<unknown>(null);
  /** The wait that counts, and where it began. Cancel, or another page, ends it. */
  const wait = React.useRef<{ at: string } | null>(null);

  const close = React.useCallback(() => {
    wait.current = null;
    setStep(null);
  }, []);
  React.useEffect(() => {
    const onFailed = (event: Event) => {
      const err = (event as Event & { payload: Error }).payload;
      // Whoever asked for the file marks a load that needs no message right after this event.
      // eslint-disable-next-line no-restricted-syntax -- next task, from an event
      setTimeout(() => {
        if (isQuiet(err) || wait.current) return;
        failed.current = err;
        setStep("ask");
      }, 0);
    };
    window.addEventListener("vite:preloadError", onFailed);
    return () => window.removeEventListener("vite:preloadError", onFailed);
  }, []);
  React.useEffect(() => (step ? pushEscape(close) : undefined), [step, close]);
  useInterval(() => {
    if (wait.current?.at !== address()) close();
  }, step === "waiting" ? 300 : null);

  const reload = async () => {
    const mine = { at: address() };
    wait.current = mine;
    setStep("waiting");
    const wanted = () => wait.current === mine && mine.at === address();
    const answered = await reloadByHand(failed.current, wanted).catch(() => false);
    if (answered || !wanted()) return;
    wait.current = null;
    setStep("silent");
  };

  if (!step) return null;
  const [title, text] = {
    ask: [
      "This did not load",
      "A part of the app did not arrive, so what you tapped may not have worked.\n\nReload the page, then tap it again. Anything typed and not saved will be lost.",
    ],
    waiting: ["One moment", "The page reloads in a few seconds. Anything typed and not saved will be lost."],
    silent: ["No signal", "The page was not reloaded. Tap it again when the signal is back."],
  }[step];
  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center">
      <div className="fixed inset-0 bg-black/40" onClick={step === "waiting" ? undefined : close} />
      <div role="dialog" aria-modal="true" className="relative mx-4 max-h-[92dvh] w-full max-w-sm overflow-y-auto rounded-[26px] bg-white p-6 text-[#1F1D1B] shadow-2xl">
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#6B5C32]/10 text-[#6B5C32]" aria-hidden="true">
          {step === "waiting" ? <span className="h-6 w-6 animate-spin rounded-full border-2 border-[#E2DDD8] border-t-[#6B5C32]" /> : <CloudOff className="h-7 w-7" />}
        </div>
        <h3 className="text-[22px] font-bold leading-tight">{title}</h3>
        <p className="mt-2 whitespace-pre-line text-[15px] leading-relaxed text-[#5A5550]">{text}</p>
        <div className="mt-6 space-y-1">
          {step === "ask" && <SheetButton onClick={() => void reload()}>Reload page</SheetButton>}
          <SheetButton look="quiet" onClick={close}>
            {{ ask: "Not now", waiting: "Cancel", silent: "OK" }[step]}
          </SheetButton>
        </div>
      </div>
    </div>
  );
}
