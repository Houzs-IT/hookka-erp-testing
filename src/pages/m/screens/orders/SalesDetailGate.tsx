// `/m/sales/:id` is the long-standing deep link for ANY sales_orders row. An SV Service Order opened through it
// (Service Case child links, old bookmarks, notifications) is redirected to the SV detail screen; a normal Sales Order
// renders exactly as before. Reads the same cached GET the detail already makes, so there is no extra request.
import { Navigate, useParams } from "react-router-dom";
import { useCachedJson } from "@/lib/cached-fetch";
import { SalesDetailScreen } from "../SalesDetailScreen";
import { svDetailPath } from "./order-model";

export function SalesDetailGate() {
  const { id = "" } = useParams();
  const { data, loading } = useCachedJson<{ data?: { isServiceOrder?: unknown; id?: unknown } }>(id ? `/api/sales-orders/${encodeURIComponent(id)}` : null);
  // Follow-up batch M9: until the read answers we do not know whether this is an SV order, so rendering the Sales detail
  // here would flash it before the redirect. A cached answer skips this (loading is false when the cache has the row).
  if (loading && !data) {
    const skel = { background: "#EFEAE1" } as const;
    return (
      <div aria-busy="true" aria-label="Loading order" style={{ display: "grid", gap: 14, padding: "calc(calc(env(safe-area-inset-top, 0px) + var(--review-strip, 0px)) + 64px) 18px 40px", maxWidth: 720, margin: "0 auto" }}>
        <div style={{ ...skel, height: 190, borderRadius: 16 }} />
        <div style={{ ...skel, height: 34, borderRadius: 999 }} />
        <div style={{ ...skel, height: 150, borderRadius: 16 }} />
      </div>
    );
  }
  if (data?.data?.isServiceOrder === true) return <Navigate to={svDetailPath(String(data.data.id ?? id))} replace />;
  // Phase 6 D6-H3: a notification / emailed link may carry the SO NUMBER (the API resolves either); open the canonical id route.
  const realId = data?.data?.id;
  if (typeof realId === "string" && realId && realId !== id) return <Navigate to={`/m/sales/${encodeURIComponent(realId)}`} replace />;
  return <SalesDetailScreen />;
}
