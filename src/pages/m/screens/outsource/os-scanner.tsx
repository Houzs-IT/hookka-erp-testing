// Outsource Work on the phone: the camera screen of the prototype ("Scanning for
// X", torch, coloured result, Done · N) around the picture every scanner of the app
// shows. A code goes to the hook's issueByScan, which issues one after the other.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CameraOff, Flashlight, X as XIcon } from "lucide-react";
import { ScanPicture } from "@/components/scan-picture";
import type { IssueFeedback, UseOutsourceIssueResult } from "@/pages/production/use-outsource-issue";
import { shortWorkerName } from "@/lib/outsource-issue-format";
import { useScanCamera } from "@/lib/scan/use-scan-camera";
import { ENGLISH, hintOf, noCameraText } from "@/lib/scan/words";
import { feedbackView } from "./os-format";
import { KEYFRAMES, TONE } from "./os-style";

const RESULT_MS = 2200;

export function ScannerOverlay({ issue, onClose }: { issue: UseOutsourceIssueResult; onClose: () => void }) {
  // Captured once when the scanner opens: what was already on screen does not count.
  const [startIds] = useState(() => new Set(issue.sessionIssues.map((item) => item.id)));
  const [startFeedback] = useState<IssueFeedback | null>(issue.feedback);
  const [hiddenFeedback, setHiddenFeedback] = useState<IssueFeedback | null>(null);
  const [blocked, setBlocked] = useState<boolean | null>(null);
  const camera = useScanCamera({
    many: true,
    onCode: (text) => issue.issueByScan(text, true),
    onNoCamera: setBlocked,
  });
  const { start, stop, torch } = camera;
  useEffect(() => {
    void start();
    return stop;
  }, [start, stop]);

  const doneCount = issue.sessionIssues.filter((item) => !startIds.has(item.id)).length;
  const feedback = issue.feedback;
  const result = feedback && feedback !== startFeedback && feedback !== hiddenFeedback ? feedback : null;

  useEffect(() => {
    if (!result) return;
    // eslint-disable-next-line no-restricted-syntax -- hides this one result; cleared when the next result replaces it or on close
    const handle = window.setTimeout(() => setHiddenFeedback(result), RESULT_MS);
    return () => window.clearTimeout(handle);
  }, [result]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const who = issue.selectedWorker ? shortWorkerName(issue.selectedWorker.name) : "";
  const view = result ? feedbackView(result, "Couldn't issue") : null;

  const body = (
    <div data-os="" role="dialog" aria-modal="true" aria-label="Scan stickers"
      style={{ position: "fixed", inset: 0, zIndex: 90, background: "#0E0D0B", color: "#FFFFFF", display: "flex", flexDirection: "column", paddingTop: "calc(env(safe-area-inset-top, 0px) + var(--review-strip, 0px))" }}>
      <style>{KEYFRAMES}</style>
      <div style={{ flex: "none", display: "flex", alignItems: "center", gap: 8, height: 56, padding: "0 14px" }}>
        <button type="button" onClick={onClose} aria-label="Close scanner"
          style={{ width: 44, height: 44, marginLeft: -8, border: "none", background: "none", color: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>
          <XIcon size={22} strokeWidth={2} />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Scanning for {who}</div>
          <div style={{ fontSize: 12, opacity: 0.7 }}>Keeps scanning until you tap Done</div>
        </div>
        {torch.has ? (
          <button type="button" onClick={() => void camera.toggleTorch()} aria-label="Torch" aria-pressed={torch.on}
            style={{ width: 44, height: 44, flex: "none", borderRadius: "50%", border: "none", background: torch.on ? "#FFFFFF" : "rgba(255,255,255,.12)", color: torch.on ? "#1F1D1B" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>
            <Flashlight size={18} strokeWidth={2} />
          </button>
        ) : null}
      </div>

      <div style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", background: "radial-gradient(70% 50% at 50% 45%,#2A2620,#0E0D0B)" }}>
        {camera.shown ? (
          <ScanPicture camera={camera} hint={hintOf(camera, ENGLISH)} />
        ) : blocked === null ? (
          // Nothing was scanned for a while: the camera went off by itself.
          <button type="button" onClick={() => void start()} style={{ position: "absolute", inset: 0, border: "none", background: "none", color: "#FFFFFF", fontFamily: "inherit", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>
            Tap to go on scanning
          </button>
        ) : (
          <div role="alert" style={{ margin: 24, maxWidth: 340, padding: "24px 18px", borderRadius: 20, background: "rgba(255,255,255,.08)", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
            <span style={{ width: 50, height: 50, borderRadius: 16, background: "rgba(240,138,120,.18)", display: "flex", alignItems: "center", justifyContent: "center" }}><CameraOff size={22} strokeWidth={1.8} color="#F08A78" /></span>
            <div style={{ fontSize: 15, fontWeight: 700 }}>{blocked ? "Camera blocked" : "Couldn't open the camera"}</div>
            <div style={{ fontSize: 13, lineHeight: 1.45, opacity: 0.85 }}>{noCameraText(blocked)}</div>
            <div style={{ fontSize: 12, lineHeight: 1.45, opacity: 0.7 }}>You can still type the sticker code on the Issue page.</div>
            <button type="button" onClick={() => { setBlocked(null); void start(); }}
              style={{ marginTop: 4, height: 44, padding: "0 20px", borderRadius: 999, border: "none", background: "rgba(255,255,255,.16)", color: "#FFFFFF", fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, cursor: "pointer" }}>
              Try again
            </button>
          </div>
        )}
        {view ? (
          <div role="status" aria-live="polite" style={{ position: "absolute", left: 16, right: 16, bottom: 16, display: "flex", alignItems: "flex-start", gap: 10, padding: "12px 14px", borderRadius: 14, background: TONE[view.tone].solid, color: "#FFFFFF", animation: "os-pop .18s ease-out" }}>
            {(() => { const Icon = TONE[view.tone].icon; return <Icon size={19} strokeWidth={2.2} style={{ flex: "none" }} />; })()}
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 14, fontWeight: 700 }}>{view.t}</span>
              <span style={{ display: "block", fontSize: 12, opacity: 0.9, marginTop: 2, lineHeight: 1.4, overflowWrap: "anywhere" }}>{view.s}</span>
            </span>
          </div>
        ) : null}
      </div>

      <div style={{ flex: "none", padding: "12px 16px calc(16px + env(safe-area-inset-bottom))", background: "#17150F" }}>
        <button type="button" onClick={onClose}
          style={{ width: "100%", height: 50, borderRadius: 14, border: "none", background: "#FFFFFF", color: "#1F1D1B", fontFamily: "inherit", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>
          Done · {doneCount} issued
        </button>
      </div>
    </div>
  );

  return typeof document === "undefined" ? body : createPortal(body, document.body);
}
