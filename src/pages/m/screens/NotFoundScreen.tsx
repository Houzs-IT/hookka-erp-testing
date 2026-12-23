// NotFoundScreen — what /m/* shows for a link that matches no screen (mistyped, retired, or a module record with no
// detail screen). Replaces the old behaviour of silently rendering Home under a wrong URL (Phase 12 B12-2, B12-11).
// Same layout as the RouteGuard "no access" page so the two read as one family.
import { useNavigate } from "react-router-dom";
import { Compass } from "lucide-react";
import { M } from "../theme";

export function NotFoundScreen({ returnTo = "/m", returnLabel = "Back to Home" }: { returnTo?: string; returnLabel?: string }) {
  const navigate = useNavigate();
  const toHome = returnTo !== "/m";
  return (
    <div role="alert" data-testid="route-not-found" style={{ padding: "64px 24px", display: "flex", flexDirection: "column", alignItems: "center", gap: 12, textAlign: "center" }}>
      <span aria-hidden="true" style={{ width: 52, height: 52, borderRadius: 16, backgroundColor: M.divider, display: "flex", alignItems: "center", justifyContent: "center", color: M.taupe }}><Compass size={24} strokeWidth={1.75} /></span>
      <div style={{ fontSize: 16, fontWeight: 700, color: M.raisin }}>Screen not found</div>
      <div style={{ fontSize: 13, lineHeight: 1.5, color: M.ink, maxWidth: 280 }}>This link doesn’t match a screen in the app. It may be mistyped, or the record is no longer available.</div>
      <button type="button" onClick={() => navigate(returnTo, { replace: true })} style={{ marginTop: 6, height: 44, padding: "0 20px", border: "none", borderRadius: 999, backgroundColor: M.taupe, color: M.paper, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>{returnLabel}</button>
      {toHome ? (
        <button type="button" onClick={() => navigate("/m", { replace: true })} style={{ height: 44, padding: "0 16px", border: "none", background: "none", color: M.taupe, fontFamily: "inherit", fontSize: 13.5, fontWeight: 600, cursor: "pointer" }}>Go to Home</button>
      ) : null}
    </div>
  );
}
