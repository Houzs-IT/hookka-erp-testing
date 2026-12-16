// AiApprovalsMobileBadge — the phone header's "N AI changes waiting for your
// approval" (owner 2026-12-16, Phone.dc.html): a 44×44 shield with an amber
// count, opening /m/ai-approvals. Hidden when nothing waits.
import { useNavigate } from "react-router-dom";
import { ShieldCheck } from "lucide-react";
import { AI_APPROVALS_MOBILE_HREF, aiApprovalsLabel } from "@/lib/ai-approvals";
import { useAiApprovalsCount } from "@/lib/use-ai-approvals-count";
import { M } from "../theme";

export function AiApprovalsMobileBadge() {
  const navigate = useNavigate();
  const waiting = useAiApprovalsCount();
  if (waiting <= 0) return null;
  return (
    <button
      type="button"
      data-testid="ai-approvals-badge"
      aria-label={aiApprovalsLabel(waiting)}
      onClick={() => navigate(AI_APPROVALS_MOBILE_HREF)}
      style={{ position: "relative", width: 44, height: 44, flex: "none", border: "none", background: "none", padding: 0, display: "flex", alignItems: "center", justifyContent: "center", color: M.raisin, cursor: "pointer", WebkitTapHighlightColor: "transparent" }}
    >
      <ShieldCheck size={22} strokeWidth={2} aria-hidden="true" />
      <span aria-hidden="true" style={{ position: "absolute", top: 6, right: 4, minWidth: 18, height: 18, boxSizing: "border-box", padding: "0 5px", borderRadius: 9, backgroundColor: "#D97706", color: "#FFFFFF", fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>
        {waiting > 99 ? "99+" : waiting}
      </span>
    </button>
  );
}
