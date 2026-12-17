// AiApprovalsScreen — /m/ai-approvals (owner 2026-12-16, Claude Design
// Phone.dc.html). The phone version of Settings › AI Connector › Approvals:
// the person's own AI changes waiting for their Approve, before -> after
// first, then two big buttons. The approval link the AI gives opens this on a
// phone (AiConnector.tsx sends #ai-approvals here). Same server calls as the
// desktop tab (useAiApprovals): each decision is claimed, re-read, run and
// audited on the server.
import { useToast } from "@/components/ui/toast";
import { expiresClock, niceModule, requestedByText, timeLeft } from "@/lib/ai-approvals";
import { useAiApprovals } from "@/pages/settings/useAiApprovals";
import { forOwnerTag } from "@/lib/ai-delegation";
import { MobileHeader } from "../components/MobileHeader";
import { M } from "../theme";
import { useBack } from "../lib/use-back";

const HIGH = { bg: "#FBF1EF", fg: "#7A2E24" };
const NORMAL = { bg: "rgba(107,92,50,.1)", fg: "#6B5C32" };

export function AiApprovalsScreen() {
  const goBack = useBack("/m");
  const { toast } = useToast();
  const { rows, waiting, busy, decide } = useAiApprovals();
  const go = (id: string, what: "approve" | "reject") =>
    decide(id, what).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
    );
  return (
    <>
      <MobileHeader title="Approvals" onBack={goBack} />
      <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: M.raisin }}>Waiting for your approval</h1>
          <p style={{ margin: "2px 0 0", fontSize: 13, color: M.ink }}>You said yes in Claude. Nothing changes until you press Approve.</p>
        </div>
        {!rows && (
          <div role="status" style={{ fontSize: 14, color: M.ink }}>
            Loading…
          </div>
        )}
        {rows && waiting.length === 0 && (
          <div data-testid="ai-approvals-empty" style={{ background: M.card, border: `1px solid ${M.border}`, borderRadius: 12, padding: 16, fontSize: 14, color: M.ink }}>
            <b style={{ color: M.raisin }}>All done.</b> New requests from Claude show up here and in the header.
          </div>
        )}
        {waiting.map((r) => {
          const tone = r.tier === "high" ? HIGH : NORMAL;
          return (
            <div key={r.id} style={{ background: M.card, border: "1px solid #EADFC2", borderRadius: 12, padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ padding: "1px 10px", borderRadius: 999, fontSize: 12, fontWeight: 700, background: tone.bg, color: tone.fg }}>{r.tier === "high" ? "HIGH-RISK" : "NORMAL"}</span>
                {r.forOwner && <span style={{ padding: "1px 10px", borderRadius: 999, fontSize: 12, fontWeight: 700, background: "rgba(37,99,235,.1)", color: "#1E40AF" }}>{forOwnerTag(r.forOwner.name)}</span>}
                <span style={{ fontSize: 12, color: M.ink }}>{[r.module ? niceModule(r.module) : "", `Expires ${expiresClock(r.expiresAt)} (${timeLeft(r.expiresAt)})`].filter(Boolean).join(" · ")}</span>
              </div>
              <div style={{ fontSize: 16, fontWeight: 600, color: M.raisin }}>{r.title}</div>
              {r.requestedBy && <div style={{ fontSize: 12, color: M.ink }}>{requestedByText(r.requestedBy)}</div>}
              {(r.pairs ?? []).map((p, i) => (
                <div key={i} style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
                  <span style={{ fontSize: 12, color: M.ink }}>
                    {p.doc} · {p.field}
                  </span>
                  <span style={{ padding: "4px 8px", borderRadius: 6, background: "#F7F5F0", color: "#5A5550", textDecoration: "line-through", wordBreak: "break-word" }}>{p.before}</span>
                  <span style={{ padding: "4px 8px", borderRadius: 6, background: "rgba(107,92,50,.1)", color: "#4D4224", fontWeight: 600, wordBreak: "break-word" }}>{p.after}</span>
                </div>
              ))}
              {!(r.pairs ?? []).length &&
                r.lines.map((l, i) => (
                  <div key={i} style={{ fontSize: 13, color: M.ink }}>
                    {l}
                  </div>
                ))}
              {(r.plain?.effects.length ?? 0) > 0 && (
                <div style={{ fontSize: 13, color: M.ink }}>
                  <div style={{ fontWeight: 600, color: "#7A2E24" }}>When it is completed, the ERP also:</div>
                  <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
                    {r.plain!.effects.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              )}
              {r.blocked && <div style={{ fontSize: 13, color: "#B42318" }}>You can't approve this: Hookka requires {r.blocked}, which you don't hold.</div>}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8, marginTop: 4 }}>
                <button type="button" disabled={busy !== null} onClick={() => void go(r.id, "reject")} style={{ height: 48, borderRadius: 10, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 15, fontWeight: 600, cursor: "pointer" }}>
                  Reject
                </button>
                <button type="button" disabled={busy !== null || !!r.blocked} onClick={() => void go(r.id, "approve")} style={{ height: 48, borderRadius: 10, border: 0, background: "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 15, fontWeight: 600, cursor: "pointer" }}>
                  {busy === r.id ? "Working…" : "Approve"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
