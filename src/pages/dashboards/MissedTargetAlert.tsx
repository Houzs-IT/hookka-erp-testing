// Missed daily production target (owner 2026-11-30): a modal on the next visit
// after a working day ended under the Daily production revenue card's average
// line. The server decides who sees it (same gate as the card) and records
// "seen" per user when it is closed. Mounted on the desktop layout and on the phone
// Home screen only (Phase 12 D12-1: a shared deep link must open the page it names,
// not this dialog), so inline styles use the phone theme's variables (dark mode)
// falling back to the desktop's light colours.
import { useEffect, useRef, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import { pushEscape } from "@/lib/escape-stack";
import { getCurrentUser } from "@/lib/auth";
import { usePermissions } from "@/lib/use-permission";
import { isAcked, markAcked } from "./missed-target-ack";
import { dayLabel } from "./dashboard-shared-lib";

type Missed = { day: string; totalSen: number; avgSen: number; bedframeSen: number; sofaSen: number; otherSen: number };

const rm = (sen: number) => formatCurrency(Math.round(sen));
const C = { card: "var(--m-card, #fff)", ink: "var(--m-raisin, #1F1D1B)", muted: "var(--m-muted, #6B7280)", btn: "#6B5C32" };

export function MissedTargetAlert() {
  const [alert, setAlert] = useState<Missed | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<() => void>(() => {});

  // The same gate as the server (requireReadOrDashboardTab "dashboard" / "operations").
  const { hasPermission, dashboardTabs } = usePermissions();
  const may = hasPermission("dashboard", "read") || !!dashboardTabs?.includes("operations");

  useEffect(() => {
    if (!may) return;
    let live = true;
    fetch("/api/dashboard/overview/missed-target")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: unknown) => { const a = (j as { alert?: Missed | null } | null)?.alert; if (live && a && !isAcked(getCurrentUser()?.id, a.day)) setAlert(a); })
      .catch(() => {});
    return () => { live = false; };
  }, [may]);

  // Open: focus the button, register on the shared Esc stack; close: record seen, give focus back.
  useEffect(() => {
    if (!alert) return;
    const back = document.activeElement as HTMLElement | null;
    btn.current?.focus();
    closeRef.current = () => {
      markAcked(getCurrentUser()?.id, alert.day);
      void fetch("/api/dashboard/overview/missed-target/seen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ day: alert.day }),
      }).catch(() => {});
      setAlert(null);
    };
    const pop = pushEscape(() => closeRef.current());
    return () => { pop(); back?.focus?.(); };
  }, [alert]);

  if (!alert) return null;
  const short = alert.avgSen - alert.totalSen;
  const pct = alert.avgSen > 0 ? Math.round((short / alert.avgSen) * 100) : 0;

  const row = (label: string, value: string, strong = false) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "4px 0", fontSize: 13, fontWeight: strong ? 700 : 400 }}>
      <span style={{ color: C.muted }}>{label}</span>
      <span style={{ color: C.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{value}</span>
    </div>
  );

  // No backdrop dismiss: a stray tap would mark the day seen before anyone read it.
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: "max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left))" }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="missed-target-title" aria-describedby="missed-target-desc"
        style={{ width: "100%", maxWidth: 380, maxHeight: "calc(100dvh - 32px)", overflowY: "auto", background: C.card, borderRadius: 14, padding: 20, boxShadow: "0 10px 30px rgba(0,0,0,.2)", fontFamily: "inherit" }}>
        <h2 id="missed-target-title" style={{ margin: 0, fontSize: 16, fontWeight: 700, color: C.ink }}>Daily production target missed</h2>
        <p id="missed-target-desc" style={{ margin: "6px 0 12px", fontSize: 13, color: C.muted }}>
          {dayLabel(alert.day)} ended {pct}% under the average per working day.
        </p>
        {row("Production revenue", rm(alert.totalSen), true)}
        {row("Target (average per working day)", rm(alert.avgSen))}
        {row("Short by", rm(short))}
        <div style={{ borderTop: "1px solid rgba(127,127,127,.25)", margin: "8px 0" }} />
        {row("Bedframe", rm(alert.bedframeSen))}
        {row("Sofa", rm(alert.sofaSen))}
        {row("Other", rm(alert.otherSen))}
        <button ref={btn} type="button" onClick={() => closeRef.current()}
          style={{ marginTop: 16, width: "100%", height: 44, border: "none", borderRadius: 10, background: C.btn, color: "#fff", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
          Got it
        </button>
      </div>
    </div>
  );
}
