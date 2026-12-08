// SignOutSheet — "Sign out" for the phone drawer and /m/more (Phase 12 B12-7).
//
//   tap Sign out → confirm sheet → POST /api/auth/logout
//     ok      → clear this device and go to /login
//     failed  → STAY signed in; say so; offer "Try again". A second, quieter choice signs this device out WITHOUT the
//               server's confirmation and says plainly that the server session was not ended.
//
// Before this, one tap in the drawer footer cleared local state whatever the server answered, so a failed request left a
// live session cookie behind a screen that said "signed out".
import { useCallback, useState, type ReactNode } from "react";
import { Sheet } from "./Sheet";
import { M } from "../theme";
import { finishLocalSignOut } from "./module-menu-data";
import { requestServerSignOut } from "../lib/sign-out";

type Phase = "closed" | "confirm" | "working" | "failed";

const BTN = { height: 46, border: "none", borderRadius: 999, fontFamily: "inherit", fontSize: 14.5, fontWeight: 700, cursor: "pointer" } as const;

export function useSignOut(): { request: () => void; sheet: ReactNode } {
  const [phase, setPhase] = useState<Phase>("closed");
  const request = useCallback(() => setPhase("confirm"), []);
  const close = useCallback(() => setPhase((p) => (p === "working" ? p : "closed")), []);
  const run = useCallback(async () => {
    setPhase("working");
    const outcome = await requestServerSignOut();
    if (outcome === "signed-out") finishLocalSignOut();
    else setPhase("failed");
  }, []);

  const failed = phase === "failed";
  const working = phase === "working";
  const sheet = (
    <Sheet open={phase !== "closed"} onClose={close} title={failed ? "Couldn’t sign out" : "Sign out?"} portal>
      {failed ? (
        <div role="alert" style={{ fontSize: 13.5, lineHeight: 1.5, color: M.ink }}>
          The server didn’t confirm the sign-out, so you’re still signed in and your session is still active. Check your connection and try again.
        </div>
      ) : (
        <div style={{ fontSize: 13.5, lineHeight: 1.5, color: M.ink }}>You’ll need to sign in again to use the app on this device.</div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 16 }}>
        <button type="button" disabled={working} onClick={() => void run()} style={{ ...BTN, background: M.taupe, color: M.paper, opacity: working ? 0.6 : 1 }}>
          {working ? "Signing out…" : failed ? "Try again" : "Sign out"}
        </button>
        <button type="button" disabled={working} onClick={close} style={{ ...BTN, background: M.divider, color: M.raisin, opacity: working ? 0.6 : 1 }}>Cancel</button>
      </div>
      {failed ? (
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: `1px solid ${M.divider}` }}>
          <div style={{ fontSize: 12.5, lineHeight: 1.5, color: M.muted }}>
            You can sign out of this device only. The server session could not be ended, so it stays active until it expires or you sign out again when you’re online.
          </div>
          <button type="button" onClick={finishLocalSignOut} style={{ ...BTN, height: 44, marginTop: 6, padding: "0 4px", background: "none", color: M.taupe, fontSize: 13.5 }}>
            Sign out on this device only
          </button>
        </div>
      ) : null}
    </Sheet>
  );
  return { request, sheet };
}
