// "Install app" for the /m office app — the More-menu row, on a computer only
// (phones and tablets get the app from the store).
//
// Desktop Chromium: one click opens the browser's own install dialog (the offer
// is caught at page load by src/lib/pwa-install). Any other browser gets a
// one-line "use your browser menu" hint. Hidden once running as the installed app.
import { useState } from "react";
import { Download } from "lucide-react";
import { MobileCard } from "./MobileCard";
import { M } from "../theme";
import {
  isComputer,
  isStandalone,
  promptInstall,
  useInstallOffer,
} from "@/lib/pwa-install";

export function InstallAppCard() {
  const offer = useInstallOffer();
  const [open, setOpen] = useState(false);

  if (!isComputer() || isStandalone()) return null;

  return (
    <MobileCard radius={14} style={{ padding: 0, marginBottom: 18, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center" }}>
        <button
          onClick={() => (offer ? void promptInstall() : setOpen((o) => !o))}
          aria-expanded={offer ? undefined : open}
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "13px 16px",
            background: "none",
            border: "none",
            cursor: "pointer",
            fontFamily: "inherit",
            textAlign: "left",
            WebkitTapHighlightColor: "transparent",
          }}
        >
          <span
            style={{
              width: 34,
              height: 34,
              borderRadius: 10,
              background: M.taupe,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flex: "none",
            }}
          >
            <Download size={18} color="#fff" strokeWidth={1.9} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: M.raisin }}>Install app</div>
            <div style={{ fontSize: 12, color: M.muted, marginTop: 1 }}>
              {offer ? "Add Hookka to your home screen" : "Tap to see how"}
            </div>
          </div>
        </button>
      </div>
      {open && !offer && (
        <div style={{ padding: "0 16px 14px 62px", fontSize: 12.5, lineHeight: 1.5, color: M.body }}>
          Open your browser menu (⋮) and choose Install app or Add to Home screen.
        </div>
      )}
    </MobileCard>
  );
}
