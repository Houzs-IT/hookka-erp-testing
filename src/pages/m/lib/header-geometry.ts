// Phone header geometry shared by MobileHeader and the rows pinned under it.
import { useResponsiveLayout } from "./responsive-layout";

/** Height of the MobileHeader row, excluding the top safe-area inset. */
export const MOBILE_HEADER_ROW = 52;

/** Where to pin a sticky row (SubTabs, the Dashboard section picker) so it sits
 * directly under the MobileHeader. Phones add the top safe-area inset, which
 * the header pads by (viewport-fit=cover); tablets keep the old offset. Both add the
 * store-review strip (review-copy-banner.tsx), which is 0 outside the review copy. */
export function useStickyBelowHeader(): number | string {
  const { mode } = useResponsiveLayout();
  return mode === "phone"
    ? `calc(${MOBILE_HEADER_ROW}px + calc(env(safe-area-inset-top, 0px) + var(--review-strip, 0px)))`
    : `calc(${MOBILE_HEADER_ROW}px + var(--review-strip, 0px))`;
}
