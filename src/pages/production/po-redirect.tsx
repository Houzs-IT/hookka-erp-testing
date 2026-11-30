// /production/:poId — there is no PO detail page (deleted 2026-04-26, owner
// request: the order page is where a PO is tracked). Links to /production/<pord-id>
// still exist (SO/CO "View", relationship map, AI chat links), and they used to
// render an empty page. This sends them to the order that owns the PO.
import { Navigate, useParams } from "react-router-dom";
import { useCachedJson } from "@/lib/cached-fetch";
import { poOwnerPath, type PoLinks } from "./po-owner-path";

export default function NavigateToPoOwner() {
  const { id } = useParams();
  const { data, loading } = useCachedJson<{ data?: PoLinks }>(
    id ? `/api/production-orders/${encodeURIComponent(id)}` : null,
  );
  if (loading) return <div className="p-6 text-sm text-[#6B7280]">Opening production order…</div>;
  return <Navigate to={poOwnerPath(data?.data)} replace />;
}
