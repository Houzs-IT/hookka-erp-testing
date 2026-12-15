// ---------------------------------------------------------------------------
// AiConnectorModules.tsx — AI Connector round 5 (owner 2026-12-13): which ERP
// modules the AI may change, one switch per module, plus one more for that
// module's high-risk changes (cancel, void, money, salary, access, mass).
// Deletes are never possible, whatever is switched on.
// All default OFF. Super Admin only (rendered from AiConnector.tsx).
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";

export type ChangeModule = { module: string; normal: number; high: number };
export type ModuleSwitchMap = Record<string, { on: boolean; high: boolean }>;

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";

function Toggle({ on, label, disabled, onClick, danger }: { on: boolean; label: string; disabled: boolean; onClick: () => void; danger: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-40 ${FOCUS} ${on ? (danger ? "bg-[#9A3B2E]" : "bg-[#6B5C32]") : "bg-[#D9D4C7]"}`}
    >
      <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

const nice = (m: string) => m.replace(/-/g, " ").replace(/^\w/, (x) => x.toUpperCase());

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
    return modules.filter((m) => (!t || m.module.includes(t) || nice(m.module).toLowerCase().includes(t)) && (!onlyOn || switches[m.module]?.on || switches[m.module]?.high));
  }, [modules, switches, q, onlyOn]);
  const onCount = modules.filter((m) => switches[m.module]?.on).length;
  const highCount = modules.filter((m) => switches[m.module]?.high).length;
  return (
    <section className="space-y-3 rounded-xl border border-[#E6E1D6] bg-white p-5">
      <div className="space-y-1">
        <h2 className="text-base font-bold">AI changes by module</h2>
        <p className="text-[13px] text-[#55534E]">
          Lets a person ask the AI to make any change they could make in that module themselves, with exactly their own permissions. They always see each field before and after and confirm it; it is logged under their name, via the AI connector. High-risk changes (cancel, void, money, salary, users and access, mass changes) need this module&apos;s second switch, and after the person&apos;s yes in chat they wait for that person&apos;s own Approve on this page. Nothing is ever deleted or removed through the AI, whatever is switched on. Sign-in, passwords, file uploads and the connector&apos;s own settings can never be changed. All off until you turn them on.
        </p>
        <p className="text-[13px] font-semibold">
          {onCount} of {modules.length} modules on · {highCount} with high-risk on{mainOn ? "" : " · main switch “Allow AI actions” is off, so none of these work yet"}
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
          return (
            <div key={m.module} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EFEBE2] py-2.5">
              <div className="min-w-0 flex-1 basis-[200px]">
                <div className="text-sm font-semibold">{nice(m.module)}</div>
                <div className="text-[12px] text-[#6B6B66]">
                  {m.normal} change{m.normal === 1 ? "" : "s"}
                  {m.high ? ` · ${m.high} high-risk` : ""}
                </div>
              </div>
              <div className="flex items-center gap-4">
                <label className="flex items-center gap-2 text-[13px] font-semibold">
                  <span className="w-8 text-right">{s.on ? "On" : "Off"}</span>
                  <Toggle on={s.on} label={`${nice(m.module)} changes`} disabled={busy} danger={false} onClick={() => onSet(m.module, false, !s.on)} />
                </label>
                {m.high > 0 && (
                  <label className="flex items-center gap-2 text-[13px] font-semibold">
                    <span className="text-right">High-risk {s.high ? "on" : "off"}</span>
                    <Toggle on={s.high} label={`${nice(m.module)} high-risk changes`} disabled={busy || !s.on} danger onClick={() => onSet(m.module, true, !s.high)} />
                  </label>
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
