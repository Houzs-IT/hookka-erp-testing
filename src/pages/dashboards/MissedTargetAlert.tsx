// Missed daily production target (owner 2026-11-30): a modal on the next visit
// after a working day ended under the Daily production revenue card's average
// line. The server decides who sees it (same gate as the card) and records
// "seen" per user when it is closed. Mounted in both shells (desktop
// DashboardLayout, phone MobileLayout), so inline styles, no Tailwind.
import { useEffect, useRef, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import { dayLabel } from "./dashboard-shared-lib";

type Missed = { day: string; totalSen: number; avgSen: number; bedframeSen: number; sofaSen: number; otherSen: number };

const rm = (sen: number) => formatCurrency(Math.round(sen));

export function MissedTargetAlert() {
  const [alert, setAlert] = useState<Missed | null>(null);
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/dashboard/overview/missed-target")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: unknown) => { const a = (j as { alert?: Missed | null } | null)?.alert; if (live && a) setAlert(a); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  function close() {
    if (!alert) return;
    void fetch("/api/dashboard/overview/missed-target/seen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ day: alert.day }),
    }).catch(() => {});
    setAlert(null);
  }

  useEffect(() => {
    if (!alert) return;
    btn.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!alert) return null;
  const short = alert.avgSen - alert.totalSen;
  const pct = alert.avgSen > 0 ? Math.round((short / alert.avgSen) * 100) : 0;

  const row = (label: string, value: string, strong = false) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "4px 0", fontSize: 13, fontWeight: strong ? 700 : 400 }}>
      <span style={{ color: "#6B7280" }}>{label}</span>
      <span style={{ color: "#1F1D1B", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{value}</span>
    </div>
  );

  return (
    <div onClick={close} style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="missed-target-title" onClick={(e) => e.stopPropagation()}
        style={{ width: "100%", maxWidth: 380, background: "#fff", borderRadius: 14, padding: 20, boxShadow: "0 10px 30px rgba(0,0,0,.2)", fontFamily: "inherit" }}>
        <h2 id="missed-target-title" style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#9A3A2D" }}>Daily production target missed</h2>
        <p style={{ margin: "6px 0 12px", fontSize: 13, color: "#4B5563" }}>
          {dayLabel(alert.day)} ended {pct}% under the average per working day.
        </p>
        {row("Production revenue", rm(alert.totalSen), true)}
        {row("Target (average per working day)", rm(alert.avgSen))}
        {row("Short by", rm(short))}
        <div style={{ borderTop: "1px solid #EEE", margin: "8px 0" }} />
        {row("Bedframe", rm(alert.bedframeSen))}
        {row("Sofa", rm(alert.sofaSen))}
        {row("Other", rm(alert.otherSen))}
        <button ref={btn} type="button" onClick={close}
          style={{ marginTop: 16, width: "100%", height: 40, border: "none", borderRadius: 10, background: "#6B5C32", color: "#fff", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
          Got it
        </button>
      </div>
    </div>
  );
}
