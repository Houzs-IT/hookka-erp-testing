// FullPageButton — the way from a phone screen to the computer page that does what the screen cannot. It opens the
// full page inside the phone frame, also for an address that has its own phone screen (lib/phone-screens.ts).
import { ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { FULL_PAGE_STATE } from "../lib/phone-screens";
import { M } from "../theme";

export function FullPageButton({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate(to, { state: FULL_PAGE_STATE })}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, minHeight: 44, marginTop: 8, padding: "0 16px", borderRadius: 999, border: `1px solid ${M.border}`, background: M.card, color: M.taupe, fontFamily: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer" }}
    >
      <ExternalLink size={15} aria-hidden />
      {label}
    </button>
  );
}
