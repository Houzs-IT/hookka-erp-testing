// Says that the figures on screen are the saved copy while the new answer is on its way.
import { useSyncExternalStore } from "react";
import { isRevalidating, subscribeRevalidating } from "@/lib/cached-fetch";

export function UpdatingHint() {
  const busy = useSyncExternalStore(subscribeRevalidating, isRevalidating, () => false);
  if (!busy) return null;
  return (
    <div
      role="status"
      className="pointer-events-none fixed right-3 top-16 z-50 rounded-full border border-[#E2DDD8] bg-white px-3 py-1 text-xs text-[#6B7280] shadow-sm print:hidden"
    >
      Updating…
    </div>
  );
}
