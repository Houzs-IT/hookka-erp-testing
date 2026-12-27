// RouteGuard — direct URL access check for every /m screen (Phase 6 D6-H2). A typed or bookmarked /m/employees used to open
// for any role; it is now checked with the same server nav gate as the screen's menu row (nav.ts mobileRouteDecision).
// Loading: a gated screen waits for the permission set (isNavAllowed fails open until it arrives). Denied: a plain "no access"
// page with a way home. The API still refuses the data either way.
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ShieldOff } from "lucide-react";
import { usePermissions } from "@/lib/use-permission";
import AccessNotLoaded from "@/components/auth/AccessNotLoaded";
import { M } from "../theme";
import { MORE_GROUPS, mobileRouteDecision } from "../nav";

export function RouteGuard({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { loading, failed, isNavAllowed, role } = usePermissions();
  const decision = mobileRouteDecision(pathname, { loading, isNavAllowed, role });
  if (decision === "allow") return <>{children}</>;
  if (decision === "loading") {
    if (failed) return <AccessNotLoaded />;
    return <div role="status" aria-busy="true" style={{ padding: "48px 24px", textAlign: "center", fontSize: 14, color: M.ink }}>Loading…</div>;
  }
  // The screen by its menu name, so the person can say which one they need.
  const screen = MORE_GROUPS.flatMap((g) => g.items).find((i) => pathname === i.path || pathname.startsWith(`${i.path}/`))?.label;
  return (
    <div role="alert" data-testid="route-denied" style={{ padding: "64px 24px", display: "flex", flexDirection: "column", alignItems: "center", gap: 12, textAlign: "center" }}>
      <span aria-hidden="true" style={{ width: 52, height: 52, borderRadius: 16, backgroundColor: M.divider, display: "flex", alignItems: "center", justifyContent: "center", color: M.taupe }}><ShieldOff size={24} strokeWidth={1.75} /></span>
      <div style={{ fontSize: 16, fontWeight: 700, color: M.raisin }}>You don’t have access to {screen ?? "this screen"}</div>
      <div style={{ fontSize: 13, lineHeight: 1.5, color: M.ink, maxWidth: 280 }}>Your account can’t open it. Ask a Super Admin if you need it.</div>
      <button type="button" onClick={() => navigate("/m", { replace: true })} style={{ marginTop: 6, height: 42, padding: "0 20px", border: "none", borderRadius: 999, backgroundColor: M.taupe, color: M.paper, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>Back to Home</button>
    </div>
  );
}
