// ---------------------------------------------------------------------------
// AiConnectorModules.tsx — AI Connector round 5 (owner 2026-12-13): which ERP
// modules the AI may change, one switch per module, plus one more for that
// module's high-risk changes (cancel, void, money, salary, access, mass).
// Deletes are never possible, whatever is switched on.
// All default OFF. Super Admin only (rendered from AiConnector.tsx).
//
// Layout (owner 2026-12-16, "the switches are confusing"): this list sits
// directly under the main switch. One row per module: name, "N normal · M
// high-risk changes", a Normal switch and a High-risk switch that stays
// disabled until Normal is on. The older named actions (meetings, email, Mail
// Center replies, PO / case notes, PO approve) follow in a small "Built-in
// actions" group with the same switches. UI only — what each switch does is
// unchanged.
// ---------------------------------------------------------------------------
import { useMemo, useState, type ReactNode } from "react";
import { moduleCounts, niceModule } from "@/lib/ai-approvals";

export type ChangeModule = { module: string; normal: number; high: number };
export type ModuleSwitchMap = Record<string, { on: boolean; high: boolean }>;

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const CARD = "rounded-xl border border-[#E6E1D6] bg-white";

export function Toggle({ on, label, disabled, onClick, danger = false }: { on: boolean; label: string; disabled: boolean; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${FOCUS} ${on ? (danger ? "bg-[#9A3B2E]" : "bg-[#6B5C32]") : "bg-[#D9D4C7]"}`}
    >
      <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

export const HIGH_RISK_LINE =
  "High-risk = cancel, void, money, salary, users and access, and mass changes. Each one also needs the person's own Approve in Hookka (top of this page) before anything changes.";

function SwitchCell({ title, on, children }: { title: string; on: boolean; children: ReactNode }) {
  return (
    <label className="flex w-[148px] items-center justify-end gap-2 text-[13px] font-semibold">
      <span className="text-right">
        {title} <span className={on ? "text-[#1F1D1A]" : "font-normal text-[#6B6B66]"}>{on ? "on" : "off"}</span>
      </span>
      {children}
    </label>
  );
}

export function AiConnectorModules({
  modules,
  switches,
  mainOn,
  busy,
  onSet,
}: {
  modules: ChangeModule[];
  switches: ModuleSwitchMap;
  mainOn: boolean;
  busy: boolean;
  onSet: (module: string, high: boolean, enabled: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [onlyOn, setOnlyOn] = useState(false);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return modules.filter((m) => (!t || m.module.includes(t) || niceModule(m.module).toLowerCase().includes(t)) && (!onlyOn || switches[m.module]?.on || switches[m.module]?.high));
  }, [modules, switches, q, onlyOn]);
  const onCount = modules.filter((m) => switches[m.module]?.on).length;
  const highCount = modules.filter((m) => switches[m.module]?.high).length;
  return (
    <section className={`${CARD} space-y-3 p-5`} aria-labelledby="ai-modules">
      <div className="space-y-1">
        <h2 id="ai-modules" className="text-base font-bold">AI changes by module</h2>
        <p className="text-[13px] text-[#55534E]">
          Normal lets a person ask the AI for any change they could make in that module themselves, with exactly their own permissions. They see each field before and after and confirm it in chat; it is logged under their name, via the AI connector.
        </p>
        <p className="rounded-lg bg-[#FBF1EF] px-3 py-2 text-[13px] text-[#7A2E24]">{HIGH_RISK_LINE}</p>
        <p className="text-[13px] text-[#55534E]">
          Nothing is ever deleted or removed through the AI, whatever is switched on. Sign-in, passwords, file uploads and the connector&apos;s own settings can never be changed. All off until you turn them on.
        </p>
        <p className="text-[13px] font-semibold">
          {onCount} of {modules.length} modules on · {highCount} with high-risk on
          {mainOn ? "" : " · the main switch is off, so none of these work yet"}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a module" aria-label="Find a module" className={`h-9 min-w-0 flex-1 basis-[220px] rounded-lg border border-[#D9D4C7] px-3 text-sm ${FOCUS}`} />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={onlyOn} onChange={(e) => setOnlyOn(e.target.checked)} />
          Only modules that are on
        </label>
      </div>
      <div className="max-h-[520px] overflow-y-auto">
        {rows.map((m) => {
          const s = switches[m.module] ?? { on: false, high: false };
          const name = niceModule(m.module);
          return (
            <div key={m.module} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EFEBE2] py-2.5">
              <div className="min-w-0 flex-1 basis-[200px]">
                <div className="text-sm font-semibold">{name}</div>
                <div className="text-[12px] text-[#6B6B66]">{moduleCounts(m)}</div>
              </div>
              <div className="flex items-center gap-4">
                <SwitchCell title="Normal" on={s.on}>
                  <Toggle on={s.on} label={`${name}: normal changes`} disabled={busy} onClick={() => onSet(m.module, false, !s.on)} />
                </SwitchCell>
                {m.high > 0 ? (
                  <SwitchCell title="High-risk" on={s.high}>
                    <Toggle on={s.high} label={`${name}: high-risk changes${s.on ? "" : " (turn Normal on first)"}`} disabled={busy || !s.on} danger onClick={() => onSet(m.module, true, !s.high)} />
                  </SwitchCell>
                ) : (
                  <span className="w-[148px] text-right text-[12px] text-[#6B6B66]">No high-risk changes</span>
                )}
              </div>
            </div>
          );
        })}
        {rows.length === 0 && <p className="py-3 text-sm text-[#6B6B66]">No module matches.</p>}
      </div>
    </section>
  );
}

export type BuiltInRow = {
  key: string;
  label: string;
  help: string;
  /** null = no switch of its own: on whenever the main switch is on. */
  on: boolean | null;
};

/** The older named actions, kept as they are, under the module list. */
export function AiConnectorBuiltIn({ rows, mainOn, busy, onSet }: { rows: BuiltInRow[]; mainOn: boolean; busy: boolean; onSet: (key: string, enabled: boolean) => void }) {
  return (
    <section className={`${CARD} space-y-2 p-5`} aria-labelledby="ai-builtin">
      <div className="space-y-1">
        <h2 id="ai-builtin" className="text-base font-bold">Built-in actions</h2>
        <p className="text-[13px] text-[#55534E]">
          Named actions from before the module switches; they work as they always have. The person sees each one first and confirms it; the ERP&apos;s own permission and checks decide, and it is logged here and in the ERP&apos;s audit trail.
        </p>
      </div>
      {rows.map((r) => (
        <div key={r.key} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EFEBE2] pt-2.5">
          <div className="min-w-0 flex-1 basis-[320px]">
            <div className="text-sm font-semibold">{r.label}</div>
            <div className="text-[13px] text-[#55534E]">{r.help}</div>
          </div>
          {r.on === null ? (
            <span className="w-[148px] text-right text-[13px] font-semibold">
              {mainOn ? "On" : "Off"} <span className="block text-[12px] font-normal text-[#6B6B66]">follows the main switch</span>
            </span>
          ) : (
            <SwitchCell title="" on={r.on}>
              <Toggle on={r.on} label={r.label} disabled={busy} onClick={() => onSet(r.key, !r.on)} />
            </SwitchCell>
          )}
        </div>
      ))}
    </section>
  );
}
