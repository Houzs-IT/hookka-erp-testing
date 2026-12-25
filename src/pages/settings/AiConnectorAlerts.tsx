// Settings › AI Connector — proactive alerts (PR D, approved design
// aiconn-design Main.dc.html):
//   AlertsCard     AI permissions › Alerts (Super Admin): one switch per type,
//                  "To: the salesperson" etc., default OFF; the daily runs.
//   MyAlertsCard   Connect › My alerts (everyone): the types the company has
//                  on; turning one off only affects you.
// The alerts arrive in the Hookka bell and through Claude's my_alerts — never
// by email or WhatsApp. Rules: src/api/lib/mcp-alerts.ts.
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { useAiAlerts } from "./useAiAlerts";
import { humanizeError } from "@/lib/humanize-error";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const CARD = "rounded-xl border border-[#E6E1D6] bg-white";

function Switch({ on, label, disabled, onClick }: { on: boolean; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-50 ${FOCUS} ${on ? "bg-[#6B5C32]" : "bg-[#D9D4C7]"}`}
    >
      <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

function useRun() {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
    } catch (e) {
      toast.error(humanizeError(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/** AI permissions › Alerts — Super Admin only. */
export function AlertsCard() {
  const { data, error, setCompany } = useAiAlerts();
  const { busy, run } = useRun();
  if (error) return <section className={`${CARD} p-5 text-sm text-[#B42318]`}>Could not load the alert settings: {error}</section>;
  if (!data || !data.isSuperAdmin) return null;
  const last = data.runs[0];
  return (
    <section className={`${CARD} flex flex-col gap-1 p-5`} aria-labelledby="ai-alerts-title">
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 id="ai-alerts-title" className="text-xs font-bold uppercase tracking-wide text-[#6B5C32]">Alerts</h2>
        <span className="text-[13px] text-[#55534E]">AI tells the person responsible, in Hookka and in Claude. Each person can turn off their own.</span>
      </div>
      {data.types.map((t) => (
        <div key={t.key} className="flex flex-wrap items-center gap-4 border-t border-[#F3F0EA] py-2.5">
          <div className="min-w-0 flex-1 basis-[260px]">
            <div className="text-sm font-semibold">{t.name}</div>
            <div className="text-xs text-[#6B6B66]">To: {t.to}</div>
          </div>
          <Switch on={t.on} label={t.name} disabled={busy} onClick={() => run(() => setCompany(t.key, !t.on), `${t.name}: ${t.on ? "off" : "on"}`)} />
        </div>
      ))}
      <ul className="mt-2 space-y-0.5 text-xs text-[#6B6B66]">
        {data.rules.map((r) => (
          <li key={r.label}>
            <b className="font-semibold text-[#55534E]">{r.label}:</b> {r.value}
          </li>
        ))}
        <li>
          <b className="font-semibold text-[#55534E]">Last run:</b> {last ? `${last.day} · ${last.sent} alert${last.sent === 1 ? "" : "s"} to ${last.people} ${last.people === 1 ? "person" : "people"}` : "not yet"}
        </li>
      </ul>
    </section>
  );
}

/** Connect › My alerts — everyone; only the types the company has switched on. */
export function MyAlertsCard() {
  const { data, error, setMine } = useAiAlerts();
  const { busy, run } = useRun();
  if (error || !data) return null;
  const on = data.types.filter((t) => t.on);
  return (
    <section className={`${CARD} p-5`} aria-labelledby="my-alerts-title">
      <h2 id="my-alerts-title" className="mb-1 text-base font-bold">My alerts</h2>
      <p className="mb-2 text-[13px] text-[#55534E]">Alerts AI sends you. Turning one off only affects you.</p>
      {on.length === 0 ? (
        <p className="border-t border-[#F3F0EA] py-2 text-[13px] text-[#6B6B66]">No alerts are switched on for the company yet.</p>
      ) : (
        on.map((t) => (
          <div key={t.key} className="flex items-center gap-4 border-t border-[#F3F0EA] py-2">
            <div className="flex-1 text-sm font-semibold">{t.name}</div>
            <Switch on={t.mine} label={t.name} disabled={busy} onClick={() => run(() => setMine(t.key, !t.mine), `${t.name}: ${t.mine ? "off for you" : "on for you"}`)} />
          </div>
        ))
      )}
    </section>
  );
}
