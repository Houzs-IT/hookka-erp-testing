// AiApprovalsScreen — /m/ai-approvals (owner 2026-12-16, Claude Design
// Phone.dc.html). The phone version of Settings › AI Connector › Approvals:
// the person's own AI changes waiting for their Approve, before -> after
// first, then two big buttons. The approval link the AI gives opens this on a
// phone (AiConnector.tsx sends #ai-approvals here). Same server calls as the
// desktop tab (useAiApprovals): each decision is claimed, re-read, run and
// audited on the server. It is the only approvals screen on a phone (owner
// 2026-12-27): the 7-day history, delegation and a Super Admin's Everyone view
// are here too, and the computer page's Approvals tab opens this one.
import { humanizeError } from "@/lib/humanize-error";
import { blockedWords } from "@/lib/error-words";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { getCurrentUser } from "@/lib/auth";
import { AiConnectorBulkPreview } from "@/pages/settings/AiConnectorBulkPreview";
import { AiDelegationPanel } from "@/pages/settings/AiDelegationPanel";
import { retryableIds, selectableIds } from "@/lib/ai-approval-select";
import { APPROVAL_FILTERS, approveAllText, expiresClock, niceModule, rejectAllText, requestedByText, timeLeft, type ApprovalFilter } from "@/lib/ai-approvals";
import { usePicks, type Pick } from "@/pages/settings/ai-pick";
import { useAiApprovals, type Approval } from "@/pages/settings/useAiApprovals";
import { PAGE, niceField, noteLine, pairDoc, hasBefore, headlinePair, niceValue, shownPairs } from "@/lib/ai-approval-view";
import { forOwnerTag } from "@/lib/ai-delegation";
import { MobileHeader } from "../components/MobileHeader";
import { PickAll, PickFrame, PickRoom, RowTick, SelectButton } from "../components/PhonePick";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { CHIP_ROW, CHIP_ROW_CLASS, chip } from "../lib/control-styles";
import { M } from "../theme";
import { ErrorCard } from "./procurement/parts";
import { useBack } from "../lib/use-back";
import { EveryoneApprovals, PastApprovals } from "./AiApprovalsPast";

const HIGH = { bg: "#FBF1EF", fg: "#7A2E24" };

export function AiApprovalsScreen() {
  const goBack = useBack("/m");
  const { toast } = useToast();
  const { rows, failed, waiting, ownWaiting, busy, working, bulk, load, decide, decideAll, repropose, resume, retry } = useAiApprovals();
  const [filter, setFilter] = useState<ApprovalFilter>("waiting");
  // Super Admin only, as on the computer; the server refuses anyone else.
  const admin = getCurrentUser()?.role === "SUPER_ADMIN";
  const [who, setWho] = useState<"mine" | "all">("mine");
  const mineNow = who === "mine" && filter === "waiting";
  const notDone = (bulk ?? []).filter((b) => !b.ok);
  // Stopped, expired or failed, and still possible to finish (owner 2026-12-22).
  const unfinished = (rows ?? []).filter((r) => r.reproposable || r.retryable);
  const go = (id: string, what: "approve" | "reject") =>
    decide(id, what).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(humanizeError(e)),
    );
  // Select, tick several or all, then one Approve / Reject (owner 2026-12-19). Own changes only.
  const picksOf = usePicks(true);
  const [ask, setAsk] = useState<"approve" | "reject" | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const selectable = selectableIds(ownWaiting);
  const own = picksOf("decide", selectable);
  const pick: Pick = {
    ...own,
    select: (on) => { setAsk(null); own.select(on); },
    toggle: (id) => { setAsk(null); own.toggle(id); },
    toggleAll: () => { setAsk(null); own.toggleAll(); },
  };
  const sel = pick.picked;
  const again = picksOf("retry", retryableIds(unfinished.slice(0, PAGE)));
  const sendAgain = (ids: string[]) =>
    void retry(ids).then((o) => {
      if (o.done) toast.success(o.message);
      for (const m of [...new Set(o.errors)].slice(0, 3)) toast.error(m);
    });
  const high = ownWaiting.filter((r) => sel.has(r.id) && r.tier === "high").length;
  const many = (what: "approve" | "reject") => {
    const ids = selectable.filter((id) => sel.has(id));
    setAsk(null);
    pick.select(false);
    decideAll(ids, what).then(
      (res) => {
        const ok = res.filter((x) => x.ok).length;
        if (ok === res.length) toast.success(what === "approve" ? `${ok} approved` : `${ok} rejected`);
        else toast.error(`${ok} of ${res.length} done. ${res.find((x) => !x.ok)?.message ?? ""}`.trim());
      },
      (e: unknown) => toast.error(humanizeError(e)),
    );
  };
  return (
    <>
      <MobileHeader title="Approvals" onBack={goBack} />
      <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
        {mineNow && (
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: M.raisin }}>Waiting for your approval</h1>
              <SelectButton pick={pick} />
            </div>
            <p style={{ margin: "2px 0 0", fontSize: 13, color: M.ink }}>You said yes in Claude. Nothing changes until you press Approve.</p>
          </div>
        )}
        {admin && <SegmentedSwitch ariaLabel="Whose" value={who} onChange={setWho} options={[{ key: "mine", label: "Mine" }, { key: "all", label: "Everyone" }]} />}
        <div role="group" aria-label="Show" className={CHIP_ROW_CLASS} style={{ ...CHIP_ROW, margin: "0 -16px", padding: "2px 16px 5px" }}>
          {APPROVAL_FILTERS.map((f) => (
            <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => setFilter(f.key)} style={chip(filter === f.key)}>
              {f.label}
            </button>
          ))}
        </div>
        {working && (
          <div role="status" aria-live="polite" style={{ position: "sticky", top: 0, zIndex: 6, background: "#FFF8E1", border: "1px solid #E9D9A6", borderRadius: 10, padding: "10px 12px", fontSize: 14, fontWeight: 600, color: "#7A5410" }}>
            {working}
          </div>
        )}
        {failed && <ErrorCard text="Your approvals could not be loaded. Check your connection and try again." onRetry={() => void load()} />}
        {!rows && !failed && (
          <div role="status" style={{ fontSize: 14, color: M.ink }}>
            Loading…
          </div>
        )}
        {notDone.length > 0 && (
          <div role="status" style={{ background: M.card, border: `1px solid ${M.border}`, borderRadius: 10, padding: "10px 12px", fontSize: 13, color: "#B42318", display: "flex", flexDirection: "column", gap: 4, wordBreak: "break-word" }}>
            {notDone.map((b) => <div key={b.id}>{(rows ?? []).find((r) => r.id === b.id)?.title ?? "One change"}: {b.message}</div>)}
          </div>
        )}
        {who === "all" && <EveryoneApprovals key={filter} filter={filter} />}
        {who === "mine" && filter !== "waiting" && rows && !failed && (
          <PastApprovals
            key={filter}
            rows={rows}
            filter={filter}
            onRepropose={(id) =>
              void repropose(id).then(
                (m) => {
                  toast.success(m);
                  setFilter("waiting");
                },
                (e: unknown) => toast.error(humanizeError(e)),
              )
            }
          />
        )}
        {mineNow && rows && !failed && waiting.length === 0 && (
          <div data-testid="ai-approvals-empty" style={{ background: M.card, border: `1px solid ${M.border}`, borderRadius: 12, padding: 16, fontSize: 14, color: M.ink }}>
            <b style={{ color: M.raisin }}>All done.</b> New requests from Claude show up here and in the header.
          </div>
        )}
        {mineNow && pick.on && (
          <PickFrame>
            <PickAll pick={pick} busy={busy !== null} />
            {sel.size > 0 && !ask && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                <button type="button" disabled={busy !== null} onClick={() => setAsk("reject")} style={{ height: 44, borderRadius: 10, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
                  Reject {sel.size}
                </button>
                <button type="button" disabled={busy !== null} onClick={() => setAsk("approve")} style={{ height: 44, borderRadius: 10, border: 0, background: "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
                  Approve {sel.size}
                </button>
              </div>
            )}
            {ask && (
              <div role="alertdialog" aria-label={ask === "approve" ? "Confirm approve selected" : "Confirm reject selected"} style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13, color: ask === "approve" ? "#7A2E24" : M.ink }}>
                <div>{ask === "approve" ? approveAllText(sel.size, high) : rejectAllText(sel.size, high)}</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                  <button type="button" onClick={() => setAsk(null)} style={{ height: 44, borderRadius: 10, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
                    Cancel
                  </button>
                  <button type="button" onClick={() => many(ask)} style={{ height: 44, borderRadius: 10, border: 0, background: ask === "approve" ? "#9A3B2E" : "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
                    {ask === "approve" ? `Yes, approve ${sel.size}` : `Yes, reject ${sel.size}`}
                  </button>
                </div>
              </div>
            )}
          </PickFrame>
        )}
        {mineNow && waiting.slice(0, limit).map((r) => (
          <PhoneRow
            key={r.id}
            r={r}
            busy={busy}
            selected={sel.has(r.id)}
            onSelect={pick.on && selectable.includes(r.id) ? () => pick.toggle(r.id) : undefined}
            onDecide={(id, what) => void go(id, what)}
          />
        ))}
        {mineNow && waiting.length > limit && (
          <button type="button" onClick={() => setLimit((n) => n + PAGE)} style={{ height: 44, borderRadius: 10, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
            Show {Math.min(PAGE, waiting.length - limit)} more ({waiting.length - limit} not shown)
          </button>
        )}
        {mineNow && unfinished.length > 0 && (
          <section aria-label="Not finished" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: M.raisin }}>Not finished ({unfinished.length})</h2>
              <SelectButton pick={again} />
            </div>
            {again.on && (
              <PickFrame>
                <PickAll pick={again} busy={busy !== null} />
                {again.picked.size > 0 && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => {
                      sendAgain([...again.picked]);
                      again.select(false);
                    }}
                    style={{ height: 44, borderRadius: 10, border: 0, background: "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}
                  >
                    Retry {again.picked.size}
                  </button>
                )}
                <div style={{ fontSize: 12, color: M.ink }}>Each one is checked again and waits for your Approve. Nothing changes yet.</div>
              </PickFrame>
            )}
            {unfinished.slice(0, PAGE).map((r) => (
              <UnfinishedRow
                key={r.id}
                r={r}
                busy={busy}
                onContinue={() =>
                  void resume(r.id).then(
                    (m) => toast.success(m),
                    (e: unknown) => toast.error(humanizeError(e)),
                  )
                }
                selected={again.picked.has(r.id)}
                onSelect={again.on && again.shown.includes(r.id) ? () => again.toggle(r.id) : undefined}
                onRetry={() => sendAgain([r.id])}
              />
            ))}
          </section>
        )}
        <div style={{ margin: "0 -20px" }}>
          <AiDelegationPanel />
        </div>
        {mineNow && (pick.on || again.on) && <PickRoom />}
      </div>
    </>
  );
}

/** A change that stopped part way (Continue) or expired / failed (Retry → it waits for Approve again). */
function UnfinishedRow({ r, busy, selected, onSelect, onContinue, onRetry }: { r: Approval; busy: string | null; selected: boolean; onSelect?: () => void; onContinue: () => void; onRetry: () => void }) {
  const ok = (r.rowResults ?? []).filter((x) => x.ok).length;
  const why = r.reproposable ? "Stopped part way" : r.state === "expired" ? "Expired, nothing changed" : r.state === "approved" ? "Partly done" : "Not done";
  return (
    <div style={{ background: selected ? "#FBF7EC" : M.card, border: `1px solid ${M.border}`, borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
        {onSelect && <RowTick name={r.title} checked={selected} busy={busy !== null} onSelect={onSelect} />}
        <div style={{ minWidth: 0, fontSize: 14, fontWeight: 600, color: M.raisin, lineHeight: 1.35, wordBreak: "break-word" }}>{r.title}</div>
      </div>
      <div style={{ fontSize: 12, color: "#B42318", wordBreak: "break-word" }}>
        {why}
        {r.bulkRows && r.rowResults ? ` — ${ok} of ${r.bulkRows} rows done` : ""}
      </div>
      {r.result && <div style={{ fontSize: 12, color: M.ink, wordBreak: "break-word" }}>{r.result}</div>}
      <button type="button" disabled={busy !== null} onClick={r.reproposable ? onContinue : onRetry} style={{ height: 44, borderRadius: 8, border: 0, background: "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
        {busy === r.id ? "Working…" : r.reproposable ? "Continue" : "Retry"}
      </button>
    </div>
  );
}

/**
 * One compact card (owner 2026-12-19: fits hundreds, nothing shown twice):
 * tick box, HIGH tag, title, the first before -> after, Reject / Approve.
 * "More" opens the other changes, notes, who asked and when it expires.
 */
function PhoneRow({ r, busy, selected, onSelect, onDecide }: { r: Approval; busy: string | null; selected: boolean; onSelect?: () => void; onDecide: (id: string, what: "approve" | "reject") => void }) {
  const [open, setOpen] = useState(false);
  const pairs = r.plain ? r.plain.changes.map((c) => ({ doc: "", field: c.label, before: c.before, after: c.after })) : shownPairs(r.pairs ?? []);
  const first = headlinePair(pairs);
  const small = { fontSize: 12, color: M.ink } as const;
  return (
    <div style={{ background: selected ? "#FBF7EC" : M.card, border: "1px solid #EADFC2", borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
        {onSelect && <RowTick name={r.title} checked={selected} busy={busy !== null} onSelect={onSelect} />}
        <div style={{ minWidth: 0, flex: 1, fontSize: 14, fontWeight: 600, color: M.raisin, lineHeight: 1.35 }}>
          {r.tier === "high" && <span style={{ marginRight: 6, padding: "0 6px", borderRadius: 4, fontSize: 11, fontWeight: 700, background: HIGH.bg, color: HIGH.fg }}>HIGH</span>}
          {r.forOwner && <span style={{ marginRight: 6, padding: "0 6px", borderRadius: 4, fontSize: 11, fontWeight: 700, background: "rgba(37,99,235,.1)", color: "#1E40AF" }}>{forOwnerTag(r.forOwner.name)}</span>}
          {r.title}
        </div>
        <span style={{ ...small, flexShrink: 0 }}>{timeLeft(r.expiresAt)}</span>
      </div>
      {first && (
        <div style={{ ...small, wordBreak: "break-word" }}>
          {niceField(first.field)}: {hasBefore(first.before) && (<><span style={{ textDecoration: "line-through" }}>{niceValue(first.before, true, first.field)}</span> → </>)}<b style={{ color: "#4D4224" }}>{niceValue(first.after, true, first.field)}</b>
          {pairs.length > 1 ? ` +${pairs.length - 1} more` : ""}
        </div>
      )}
      {r.blocked && <div style={{ fontSize: 12, color: "#B42318" }}>You can't approve this: you do not have {blockedWords(r.blocked)}.</div>}
      {open && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, color: M.ink, wordBreak: "break-word" }}>
          <div style={small}>{[r.module ? niceModule(r.module) : "", `Expires ${expiresClock(r.expiresAt)}`, requestedByText(r.requestedBy)].filter(Boolean).join(" · ")}</div>
          {(r.bulkRows ?? 0) > 0 ? <AiConnectorBulkPreview title={r.title} rows={r.bulkRows!} pairs={pairs} /> : pairs.map((p, i) => (
            <div key={i}>
              {[pairDoc(p.doc, r.title), niceField(p.field)].filter(Boolean).join(" · ")}: {hasBefore(p.before) && (<><span style={{ textDecoration: "line-through" }}>{niceValue(p.before, false, p.field)}</span> → </>)}<b style={{ color: "#4D4224" }}>{niceValue(p.after, false, p.field)}</b>
            </div>
          ))}
          {!pairs.length && r.lines.map((l, i) => <div key={i}>{l}</div>)}
          {!r.plain && r.notes.length > 0 && <div>{noteLine(r.notes, pairs.length > 0)}</div>}
          {(r.sent?.length ?? 0) > 0 && (
            <details>
              <summary style={{ cursor: "pointer", color: "#6B5C32" }}>Everything that is sent</summary>
              {r.sent!.map((s, i) => (
                <div key={i} style={{ marginTop: 4, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{s}</div>
              ))}
            </details>
          )}
          {/* Super Admin only: the server sends the raw calls to nobody else. */}
          {(r.requests?.length ?? 0) > 0 && (
            <details>
              <summary style={{ cursor: "pointer", color: "#6B5C32" }}>Technical details</summary>
              {r.requests!.map((q, i) => (
                <pre key={i} style={{ margin: "4px 0 0", maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 11 }}>{`${q.method} ${q.path}\n${JSON.stringify(q.body, null, 2)}`}</pre>
              ))}
            </details>
          )}
          {(r.plain?.effects.length ?? 0) > 0 && (
            <div>
              <div style={{ fontWeight: 600, color: "#7A2E24" }}>When it is completed, Hookka also:</div>
              <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
                {r.plain!.effects.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) minmax(0, 1fr)", gap: 6 }}>
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{ height: 40, padding: "0 10px", borderRadius: 8, border: 0, background: "transparent", color: "#6B5C32", fontFamily: "inherit", fontSize: 13, fontWeight: 600 }}>
          {open ? "Less" : "More"}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => onDecide(r.id, "reject")} style={{ height: 40, borderRadius: 8, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
          Reject
        </button>
        <button type="button" disabled={busy !== null || !!r.blocked} onClick={() => onDecide(r.id, "approve")} style={{ height: 40, borderRadius: 8, border: 0, background: "#6B5C32", color: "#fff", fontFamily: "inherit", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
          {busy === r.id ? "Working…" : "Approve"}
        </button>
      </div>
    </div>
  );
}
