// ---------------------------------------------------------------------------
// AiConnectorModules.tsx — the AI permissions tab of Settings › AI Connector
// (Super Admin only; owner 2026-12-16 redesign, Main.dc.html).
//
//   One-tap setup   Read-only / Everyday / Full access (Full needs a confirm);
//                   the current one is marked, or "Custom".
//   Main switch     unchanged; the module section dims while it is off.
//   Per module      Off / Normal / + High-risk — the module's existing pair of
//                   switches (High implies Normal). Per group: All off / All
//                   Normal / All + High-risk. Search kept.
//   Named actions   folded in as rows: Mail Center replies, Meetings & email
//                   (default ON), Notes & tags; "Approve purchase orders"
//                   follows Purchase orders + High-risk.
//
// Every change is ONE call to POST /api/mcp-admin/admin/switches (one
// transaction, one audit entry per switch that changed). Same gates as before.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { PRESETS } from "@/lib/ai-approvals";

export type Level = "off" | "normal" | "high";
export type PlanRow = { module: string; label: string; group: string; normal: number; high: number; hasHigh: boolean; level: Level; help: string };
export type Plan = { rows: PlanRow[]; preset: "read" | "everyday" | "full" | "custom"; main: boolean; poApprovalMatches: boolean };
export type SwitchSet = { module: string; normal: boolean; high: boolean };

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const CARD = "rounded-xl border border-[#E2DDD8] bg-white shadow-sm";
const MINI = `h-[30px] whitespace-nowrap rounded-[7px] border border-[#E2DDD8] bg-white px-2.5 text-xs font-semibold text-[#4D4224] hover:bg-[#FAF8F3] disabled:opacity-50 ${FOCUS}`;
const BTN = `inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg px-4 text-sm font-semibold disabled:opacity-50 ${FOCUS}`;
const KICK = "text-[11px] font-bold uppercase tracking-[.08em] text-[#6B5C32]";

const toSet = (module: string, level: Level, hasHigh: boolean): SwitchSet => {
  const lv = level === "high" && !hasHigh ? "normal" : level;
  return { module, normal: lv !== "off", high: lv === "high" };
};

export function Toggle({ on, label, disabled, onClick }: { on: boolean; label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-40 ${FOCUS} ${on ? "bg-[#6B5C32]" : "bg-[#D9D4C7]"}`}
    >
      <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

function Seg({ label, sel, high, onClick, disabled }: { label: string; sel: boolean; high?: boolean; onClick: () => void; disabled: boolean }) {
  const cls = sel ? (high ? "bg-[#9A3B2E] text-white" : "bg-white text-[#1F1D1B] shadow-[0_1px_2px_rgba(17,24,39,.1),0_0_0_1px_rgba(17,24,39,.06)]") : "bg-transparent text-[#5A5550]";
  return (
    <button type="button" aria-pressed={sel} disabled={disabled} onClick={onClick} className={`h-8 whitespace-nowrap rounded-[7px] px-3 text-[13px] font-semibold disabled:opacity-50 ${FOCUS} ${cls}`}>
      {label}
    </button>
  );
}

export function AiConnectorPermissions({
  plan,
  busy,
  onApply,
  onPreset,
  onMain,
}: {
  plan: Plan;
  busy: boolean;
  /** One call, one transaction: the rows to set. */
  onApply: (list: SwitchSet[], what: string) => void;
  onPreset: (preset: "read" | "everyday" | "full") => void;
  onMain: (on: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [onlyOn, setOnlyOn] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const groups = useMemo(() => {
    const t = q.trim().toLowerCase();
    const by = new Map<string, PlanRow[]>();
    for (const r of plan.rows) {
      if (t && !r.label.toLowerCase().includes(t) && !r.module.includes(t)) continue;
      if (onlyOn && r.level === "off") continue;
      by.set(r.group, [...(by.get(r.group) ?? []), r]);
    }
    return [...by.entries()];
  }, [plan.rows, q, onlyOn]);
  const nOn = plan.rows.filter((r) => r.level !== "off").length;
  const highCapable = plan.rows.filter((r) => r.hasHigh).length;
  const setGroup = (rows: PlanRow[], level: Level, name: string) => onApply(rows.map((r) => toSet(r.module, level, r.hasHigh)), `${name}: all ${level === "off" ? "off" : level === "normal" ? "Normal" : "+ High-risk"}`);

  return (
    <div className="flex flex-col gap-5">
      <section className={`${CARD} flex flex-col gap-3 p-5`} aria-labelledby="ai-presets">
        <div className="flex flex-wrap items-baseline gap-3">
          <h2 id="ai-presets" className={KICK}>
            One-tap setup
          </h2>
          <span className="text-[13px] text-[#5A5550]">Pick a level for every module at once. You can still fine-tune below.</span>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3">
          {PRESETS.map((p) => {
            const sel = plan.preset === p.key;
            const tone = p.key === "full" ? "#9A3B2E" : p.key === "everyday" ? "#6B5C32" : "#5A5550";
            return (
              <button
                key={p.key}
                type="button"
                aria-pressed={sel}
                disabled={busy}
                onClick={() => (p.key === "full" ? setConfirmFull(true) : onPreset(p.key))}
                className={`flex flex-col gap-1 rounded-[10px] border-2 px-4 py-3.5 text-left disabled:opacity-60 ${FOCUS}`}
                style={{ borderColor: sel ? tone : "#E2DDD8", background: sel ? (p.key === "full" ? "#FBF1EF" : p.key === "everyday" ? "rgba(107,92,50,.06)" : "#F7F5F0") : "#fff" }}
              >
                <span className="flex items-center gap-2 text-[15px] font-bold" style={{ color: tone }}>
                  {p.name}
                  {sel && (
                    <span className="rounded-full px-2 py-px text-[11px] text-white" style={{ background: tone }}>
                      Current
                    </span>
                  )}
                </span>
                <span className="text-[13px] text-[#5A5550]">{p.help}</span>
              </button>
            );
          })}
        </div>
        {plan.preset === "custom" && (
          <div className="text-[13px] text-[#5A5550]">
            Current: <b className="text-[#1F1D1B]">Custom</b> — set module by module below.
          </div>
        )}
        <p className="text-xs text-[#5A5550]">Everyday and Full access also turn the main switch on. Read-only leaves the main switch as it is.</p>
        {confirmFull && (
          <div role="alertdialog" aria-label="Confirm full access" className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-[10px] border border-[#E9C8C1] bg-[#FBF1EF] px-4 py-3.5">
            <div className="min-w-0 flex-1 basis-[320px] text-[#7A2E24]">
              <b>Turn on high-risk for all {highCapable} modules?</b> AI may then ask to cancel, void, change prices or record payments. Every one still needs the person to press Approve.
            </div>
            <div className="flex gap-2">
              <button type="button" className={`${BTN} border border-[#D9D4C7] bg-white`} onClick={() => setConfirmFull(false)}>
                Cancel
              </button>
              <button
                type="button"
                className={`${BTN} bg-[#9A3B2E] text-white`}
                onClick={() => {
                  setConfirmFull(false);
                  onPreset("full");
                }}
              >
                Yes, turn on all
              </button>
            </div>
          </div>
        )}
      </section>

      <section className={CARD} aria-labelledby="ai-main">
        <div className="flex flex-wrap items-center gap-5 p-5">
          <div className="min-w-0 flex-1 basis-[380px]">
            <div className={KICK}>Main switch</div>
            <h2 id="ai-main" className="mt-0.5 text-[17px] font-bold">
              Allow AI to make changes
            </h2>
            <p className="mt-0.5 text-[13px] text-[#5A5550]">
              {plan.main ? "On. The AI may change data only in the modules allowed below." : "Off. The AI can only read. Module settings are kept but do nothing."} Each change is shown to the person first and done only after they confirm; up to 30 a day per person.
            </p>
          </div>
          <label className="flex items-center gap-3 text-sm font-semibold">
            <span>{plan.main ? "On" : "Off"}</span>
            <Toggle on={plan.main} label="Allow AI to make changes (main switch)" disabled={busy} onClick={() => onMain(!plan.main)} />
          </label>
        </div>
        <div className={`flex flex-col gap-3.5 border-t border-[#EFEBE2] p-5 transition-opacity ${plan.main ? "" : "opacity-45"}`} data-dimmed={!plan.main}>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1 basis-[320px]">
              <div className={KICK}>Per module</div>
              <h2 className="mt-0.5 text-[17px] font-bold">What the AI may change</h2>
              <p className="text-[13px] font-semibold">
                {nOn} of {plan.rows.length} modules can change
              </p>
            </div>
            <label className="flex flex-[0_1_240px] flex-col gap-0.5 text-xs text-[#5A5550]">
              Find a module
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Invoices" className={`h-9 rounded-lg border border-[#D9D4C7] px-3 text-sm text-[#1F1D1B] ${FOCUS}`} />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={onlyOn} onChange={(e) => setOnlyOn(e.target.checked)} />
              Only modules that are on
            </label>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-[#5A5550]">
            <span>
              <b className="text-[#1F1D1B]">Off</b> read only
            </span>
            <span>
              <b className="text-[#4D4224]">Normal</b> changes after a yes in chat
            </span>
            <span>
              <b className="text-[#9A3B2E]">+ High-risk</b> cancel, void, price, pay, approve, salary, access, bulk — also needs the person&apos;s own Approve
            </span>
          </div>
          <p className="text-xs text-[#5A5550]">Nothing is ever deleted or removed through the AI, whatever is switched on. Sign-in, passwords, file uploads and the connector&apos;s own settings can never be changed.</p>
          {!plan.poApprovalMatches && <p className="rounded-lg bg-[#FBF3DD] px-3 py-2 text-xs text-[#7A5410]">&quot;Approve purchase orders&quot; is set differently from Purchase orders + High-risk. It will follow Purchase orders the next time you set that row.</p>}
          {groups.map(([name, rows]) => {
            const hasHigh = rows.some((r) => r.hasHigh);
            return (
              <div key={name}>
                <div className="flex flex-wrap items-center gap-2 border-b border-[#EFEBE2] pb-1.5 pt-2.5">
                  <span className="flex-1 text-[11px] font-bold uppercase tracking-[.08em] text-[#5A5550]">{name}</span>
                  <button type="button" className={MINI} disabled={busy} onClick={() => setGroup(rows, "off", name)}>
                    All off
                  </button>
                  <button type="button" className={MINI} disabled={busy} onClick={() => setGroup(rows, "normal", name)}>
                    All Normal
                  </button>
                  {hasHigh && (
                    <button type="button" className={`${MINI} text-[#9A3B2E]`} disabled={busy} onClick={() => setGroup(rows, "high", name)}>
                      All + High-risk
                    </button>
                  )}
                </div>
                {rows.map((m) => (
                  <div key={m.module} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[#F3F0EA] py-2.5">
                    <div className="min-w-0 flex-1 basis-[260px]">
                      <div className="font-semibold">{m.label}</div>
                      <div className="text-xs text-[#5A5550]">{m.help}</div>
                    </div>
                    <div role="group" aria-label={`${m.label} access`} className="inline-flex gap-[3px] rounded-[10px] border border-[#E5E1D6] bg-[#EFEBE2] p-[3px]">
                      <Seg label="Off" sel={m.level === "off"} disabled={busy} onClick={() => onApply([toSet(m.module, "off", m.hasHigh)], `${m.label}: Off`)} />
                      <Seg label="Normal" sel={m.level === "normal"} disabled={busy} onClick={() => onApply([toSet(m.module, "normal", m.hasHigh)], `${m.label}: Normal`)} />
                      {m.hasHigh ? (
                        <Seg label="+ High-risk" high sel={m.level === "high"} disabled={busy} onClick={() => onApply([toSet(m.module, "high", m.hasHigh)], `${m.label}: + High-risk`)} />
                      ) : (
                        <span className="inline-flex h-8 items-center px-2.5 text-xs text-[#8A8580]">no high-risk</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
          {groups.length === 0 && <p className="py-3 text-sm text-[#6B6B66]">No module matches.</p>}
        </div>
      </section>
    </div>
  );
}
