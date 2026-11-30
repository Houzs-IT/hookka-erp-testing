// /production/:id — no PO detail page exists; send a PO link to the order that owns it.
// ?fresh=1 is the read that checks production-orders:read and the org (the plain GET does not).
import { Navigate, useParams } from "react-router-dom";
import { useCachedJson } from "@/lib/cached-fetch";
import { poOwnerPath, type PoLinks } from "./po-owner-path";

export default function NavigateToPoOwner() {
  const { id } = useParams();
  const { data, loading } = useCachedJson<{ data?: PoLinks }>(
    id ? `/api/production-orders/${encodeURIComponent(id)}?fresh=1` : null,
  );
  if (loading) return <div className="p-6 text-sm text-[#6B7280]">Opening production order…</div>;
  return <Navigate to={poOwnerPath(data?.data)} replace />;
}
