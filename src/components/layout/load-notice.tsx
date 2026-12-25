import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { clearLoadFailures, hasLoadFailures, subscribeLoadFailures } from "@/lib/load-failures";

/** One calm line at the top of the page when something it asked for did not come. Gone on the next page. It fades in
 *  after a second, so a busy server that answers the second time does not make it blink. Inside a `data-load-frame`
 *  (the phone and worker shells) it steps aside for a page that already says so in its own alert. The worker
 *  portal passes its own language. */
export function LoadNotice({
  message = "Some information could not be loaded. What you see may not be complete.",
  action = "Load again",
  className = "mx-4 mt-3 md:mx-6",
}: {
  message?: string;
  action?: string;
  className?: string;
}) {
  const { pathname } = useLocation();
  const missing = useSyncExternalStore(subscribeLoadFailures, hasLoadFailures, () => false);
  useEffect(() => clearLoadFailures, [pathname]);
  if (!missing) return null;
  return (
    <div
      role="alert"
      data-load-notice
      className={`${className} [[data-load-frame]:has([role=alert]:not([data-load-notice]))_&]:hidden opacity-100 transition-opacity delay-1000 starting:opacity-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border border-[#E8D3A8] bg-[#FBF5E6] px-3 py-2 text-sm text-[#6B5326] print:hidden`}
    >
      <span>{message}</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="min-h-11 rounded-md border border-[#D9BF87] bg-white px-4 font-medium text-[#6B5326] hover:bg-[#FFFCF5] md:min-h-8"
      >
        {action}
      </button>
    </div>
  );
}
