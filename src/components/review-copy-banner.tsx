import { useState } from "react";
import { REVIEW_BANNER_COOKIE } from "@/lib/review-cookie";
import { useInterval } from "@/lib/scheduler";

const inReviewCopy = () => document.cookie.split("; ").includes(`${REVIEW_BANNER_COOKIE}=1`);

/** A thin strip over every screen while the browser is in the store-review copy. */
export function ReviewCopyBanner() {
  const [show, setShow] = useState(inReviewCopy);
  // Cookies raise no event; sign-in and sign-out happen without a page load.
  useInterval(() => setShow(inReviewCopy()), 1000);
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
