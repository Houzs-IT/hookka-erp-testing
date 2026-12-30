// Shown while a page's code downloads. The sidebar and top bar stay; the page
// name is real text straight away, and grey bars stand only where rows will be.
import { useLocation } from "react-router-dom";
import { Skeleton } from "@/components/ui/skeleton";
import { normalise, titleForPath } from "@/lib/route-titles";

export function RouteLoading() {
  const { pathname } = useLocation();
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-[#1F1D1B]">{titleForPath(normalise(pathname))}</h1>
        <p role="status" data-page-loading className="text-xs text-[#6B7280]">Loading…</p>
      </div>
      <div className="rounded-lg border border-[#E2DDD8] bg-white p-4 space-y-4" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} height={14} />
        ))}
      </div>
    </div>
  );
}
