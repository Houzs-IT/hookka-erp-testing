// Settings › AI Connector › Alerts (PR D): the Super Admin's switch per alert
// type and each person's own opt-out, backed by /api/mcp-admin/alerts. Kept in
// its own file (react-refresh: a component file exports components only).
import { useCallback, useEffect, useState } from "react";
import { humanizeError } from "../../lib/humanize-error";

export type AlertTypeRow = { key: string; name: string; to: string; on: boolean; mine: boolean };
export type AlertRun = { day: string; startedAt: string; finishedAt: string | null; people: number; sent: number; note: string };
export type AiAlerts = { isSuperAdmin: boolean; types: AlertTypeRow[]; rules: { label: string; value: string }[]; runs: AlertRun[] };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const j = (await r.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r.ok || !j || j.success === false) throw new Error(j?.error || humanizeError({ status: r.status }));
  return j.data as T;
}

export function useAiAlerts() {
  const [data, setData] = useState<AiAlerts | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await call<AiAlerts>("/api/mcp-admin/alerts"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open; state is set after the await
    void load();
  }, [load]);

  const setCompany = useCallback(
    async (type: string, on: boolean) => {
      await call("/api/mcp-admin/alerts/admin", { method: "PUT", body: JSON.stringify({ type, on }) });
      await load();
    },
    [load],
  );

  const setMine = useCallback(
    async (type: string, on: boolean) => {
      await call("/api/mcp-admin/alerts/me", { method: "PUT", body: JSON.stringify({ type, on }) });
      await load();
    },
    [load],
  );

  return { data, error, setCompany, setMine };
}
