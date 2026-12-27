import { useLayoutEffect, useState } from "react";
import { REVIEW_BANNER_COOKIE } from "@/lib/review-cookie";
import { useInterval } from "@/lib/scheduler";

const inReviewCopy = () => document.cookie.split("; ").includes(`${REVIEW_BANNER_COOKIE}=1`);

/** A thin strip over every screen while the browser is in the store-review copy. */
export function ReviewCopyBanner() {
  const [show, setShow] = useState(inReviewCopy);
  // Cookies raise no event; sign-in and sign-out happen without a page load.
  useInterval(() => setShow(inReviewCopy()), 1000);
  // The strip is fixed over the top of the page, so /worker and /m leave room for it. --review-strip is the text
  // line, for headers that already pad by the status bar; --review-cover is the whole strip, for those that do not.
  useLayoutEffect(() => {
    if (!show) return;
    const root = document.documentElement.style;
    root.setProperty("--review-strip", "16px");
    root.setProperty("--review-cover", "calc(env(safe-area-inset-top, 0px) + 16px)");
    return () => {
      root.removeProperty("--review-strip");
      root.removeProperty("--review-cover");
    };
  }, [show]);
  if (!show) return null;
  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-0 z-[10000] bg-[#9A3A2D] text-center text-[11px] font-semibold leading-4 text-white print:hidden"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      Store review copy. Nothing here is real.
    </div>
  );
}
