// useAiApprovals — the person's own AI changes waiting for their Approve, and
// the single / bulk decisions on them. Shared by Settings › AI Connector
// (Approvals tab) and the phone screen /m/ai-approvals (owner 2026-12-16).
// Every decision goes through the server: claim, the same stale re-read, run
// and audit, one row at a time (routes/mcp-admin.ts).
import { humanizeError } from "@/lib/humanize-error";
import { useCallback, useEffect, useRef, useState } from "react";
import { AI_APPROVALS_CHANGED } from "@/lib/ai-approvals";
import { approveOrder, runInOrder } from "@/lib/ai-approval-select";

export type ApprovalState = "waiting" | "approved" | "failed" | "rejected" | "expired" | "running" | "interrupted";
export type Approval = {
  id: string;
  state: ApprovalState;
  tier: "high" | "normal";
  module: string;
  title: string;
  lines: string[];
  /** A plain-language view (a job card backfill): one sentence, facts, before -> after and what else the ERP does. No ids. */
  plain?: { sentence: string; facts: { label: string; value: string }[]; changes: { label: string; before: string; after: string }[]; effects: string[] };
  /** Before -> after, from the before-read stored with the proposal. */
  pairs?: { doc: string; field: string; before: string; after: string }[];
  notes: string[];
  calls: string[];
  /** Everything the change sends, in words; one per save. */
  sent?: string[];
  /** The raw calls (method, path, full body): sent to a Super Admin only. */
  requests?: { method: string; path: string; body: unknown }[];
  waitingSince: string;
  expiresAt: string;
  result: string;
  /** The Hookka account whose AI connection asked for it (owner 2026-12-17). */
  requestedBy?: { id: string; name: string; login: string };
  /** A colleague's change this person approves for while they are away (PR C, delegation). */
  forOwner?: { id: string; name: string };
  delegationEndsAt?: string;
  /** Why this person cannot approve it (the ERP permission they lack); "" = they can. */
  blocked?: string;
  /** A bulk change (PR E): how many rows, and once approved the result of each row. */
  bulkRows?: number;
  rowResults?: { row: number; record: string; ok: boolean; status: number; text: string; state?: "ran" | "uncertain" | "reproposed" }[];
  /** A bulk that is running or stopped part way: which rows ran, are uncertain (started, no result), did not run. */
  bulkProgress?: { ran: number[]; uncertain: number[]; notRun: number[]; reproposed: number[] };
  /** Interrupted, with rows that did not run: they may be proposed again as a new change. */
  reproposable?: boolean;
  /** Expired or failed, and its details are still kept: Retry makes a new change that waits for Approve. */
  retryable?: boolean;
  /** Not saved when it was approved, and completed since (a job card). */
  doneSince?: boolean;
};
/** more: a bulk change ran one part and has rows left. */
export type BulkResult = { id: string; ok: boolean; status: number; message: string; more?: boolean; waits?: boolean };
type Ran = { message: string; more?: boolean };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init }).catch(() => null);
  const j = (await r?.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r?.ok || !j || j.success === false) throw new Error(j?.error || "Hookka did not answer. Check your internet connection and try again.");
  return j.data as T;
}

const continueUrl = (id: string) => `/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/continue`;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A large bulk change runs in parts of about 20 s: ask for the next part until every row has run
 * (owner 2026-12-22). `onPart` re-reads the list so the count goes up on screen. When no row moves for
 * a while, another request still holds one: stop asking and say so.
 */
async function runToEnd(id: string, first: Ran, onPart: () => Promise<void>, say: (m: string) => void = () => {}): Promise<string> {
  let d = first;
  let still = 0;
  while (d.more) {
    say(d.message.split("\n")[0]);
    await onPart();
    const last = d.message;
    d = await call<Ran>(continueUrl(id), { method: "POST", body: "{}" });
    if (!d.more) break;
    still = d.message === last ? still + 1 : 0;
    if (still >= 5) throw new Error(`${d.message.replace(/\.$/, "")}. One row is still being worked on: press Continue in 5 minutes.`);
    if (still) await wait(3_000);
  }
  return d.message.split("\n")[0];
}

export function useAiApprovals() {
  const [rows, setRows] = useState<Approval[] | null>(null);
  /** The list did not come: "nothing is waiting" would be a guess. What was read before stays on screen. */
  const [failed, setFailed] = useState(false);
  const [busy, setBusyState] = useState<string | null>(null);
  // What is happening right now, for the "working" bar (owner 2026-12-22: "没有loading的东西让我知道 ... 我以为卡着了").
  const [working, setWorking] = useState<string | null>(null);
  // One decision at a time: a second click while one runs is ignored, never sent twice (owner: "approve要点好几次").
  const inFlight = useRef(false);
  const setBusy = useCallback((v: string | null) => {
    inFlight.current = v !== null;
    setBusyState(v);
    if (v === null) setWorking(null);
  }, []);
  const [bulk, setBulk] = useState<BulkResult[] | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await call<{ approvals: Approval[] }>("/api/mcp-admin/me/approvals");
      setRows(d.approvals);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open; state is set after the await
    void load();
  }, [load]);
  // An Undo prepared on Activity › AI changes lands here too (PR B).
  useEffect(() => {
    const on = () => void load();
    window.addEventListener(AI_APPROVALS_CHANGED, on);
    return () => window.removeEventListener(AI_APPROVALS_CHANGED, on);
  }, [load]);

  // A bulk change that is running is re-read every 30s (owner 2026-12-22: "如果没有刷新呢"), so its rows count
  // up on screen, and one that stopped turns into "Stopped part way" without anyone reloading the page.
  const anyRunning = (rows ?? []).some((r) => r.state === "running");
  useEffect(() => {
    if (!anyRunning) return;
    // eslint-disable-next-line no-restricted-syntax -- cleared by this effect's cleanup
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [anyRunning, load]);

  const after = useCallback(async () => {
    setBusy(null);
    await load();
    window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
  }, [load]);

  /** One row. Returns the server's message (throws with the refusal). A colleague's row goes to the delegated route. */
  const decide = useCallback(
    async (id: string, what: "approve" | "reject"): Promise<string> => {
      if (inFlight.current) return "Still working on the last one.";
      setBusy(id);
      setWorking(what === "approve" ? "Approving… large changes take a while. Keep this page open." : "Rejecting…");
      try {
        const forOther = (rows ?? []).some((r) => r.id === id && r.forOwner);
        const base = forOther ? "/api/mcp-admin/me/delegated" : "/api/mcp-admin/me/approvals";
        const d = await call<Ran>(`${base}/${encodeURIComponent(id)}/${what}`, { method: "POST", body: "{}" });
        return await runToEnd(id, d, load, (m) => setWorking(`Approving… ${m} Keep this page open.`));
      } finally {
        await after();
      }
    },
    [after, load, rows],
  );

  /** Approve / Reject the ticked rows (or all): the caller's own waiting rows, decided one by one on the server. */
  const decideAll = useCallback(
    async (ids: string[], what: "approve" | "reject"): Promise<BulkResult[]> => {
      if (inFlight.current) return [];
      setBusy("*");
      try {
        // One change per request, one after another (owner 2026-12-22): a change can carry hundreds of rows,
        // and 50 of them in one request ran past what the server and browser allow. One that fails is
        // reported on its own line and the rest still run.
        const ordered = approveOrder(ids, rows ?? []);
        const results = await runInOrder(ordered, async (id): Promise<BulkResult> => {
          const n = ordered.indexOf(id) + 1;
          setWorking(`${what === "approve" ? "Approving" : "Rejecting"} ${n} of ${ids.length}… Keep this page open.`);
          try {
            const d = await call<{ results: BulkResult[] }>("/api/mcp-admin/me/approvals/bulk", { method: "POST", body: JSON.stringify({ action: what, ids: [id] }) });
            const r = d.results[0];
            return r?.more ? { ...r, more: false, message: await runToEnd(r.id, r, load, (m) => setWorking(`Approving ${n} of ${ids.length}: ${m} Keep this page open.`)) } : r;
          } catch (e) {
            return { id, ok: false, status: 0, message: `${humanizeError(e)} Look at it under Done before you try again.` };
          }
        });
        setBulk(results);
        return results;
      } finally {
        await after();
      }
    },
    [after, load, rows],
  );

  /** A bulk that stopped part way: the rows that did not run become a NEW proposal (never the uncertain ones). */
  const repropose = useCallback(
    async (id: string): Promise<string> => {
      setBusy(id);
      try {
        const d = await call<{ message: string }>(`/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/repropose-remaining`, { method: "POST", body: "{}" });
        return d.message;
      } finally {
        await after();
      }
    },
    [after],
  );

  /** A bulk that stopped part way: run the rows that have not run (the person approved them already). */
  const resume = useCallback(
    async (id: string): Promise<string> => {
      setBusy(id);
      try {
        setWorking("Continuing… Keep this page open.");
        return await runToEnd(id, await call<Ran>(continueUrl(id), { method: "POST", body: "{}" }), load, (m) => setWorking(`Continuing… ${m} Keep this page open.`));
      } finally {
        await after();
      }
    },
    [after, load],
  );

  /** Expired or failed changes: each becomes a new change that waits for Approve. Nothing is changed yet. */
  const retry = useCallback(
    async (ids: string[]): Promise<{ done: number; message: string; errors: string[] }> => {
      setBusy(ids.length === 1 ? ids[0] : "*");
      setWorking("Checking again…");
      const errors: string[] = [];
      let message = "";
      try {
        for (const id of ids) {
          try {
            message = (await call<Ran>(`/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/retry`, { method: "POST", body: "{}" })).message;
          } catch (e) {
            errors.push(humanizeError(e));
          }
        }
        const done = ids.length - errors.length;
        return { done, errors, message: ids.length === 1 ? message : `${done} of ${ids.length} are ready again. Look under Waiting and press Approve.` };
      } finally {
        await after();
      }
    },
    [after],
  );

  const waiting = (rows ?? []).filter((r) => r.state === "waiting");
  /** Only the person's own: "Approve all" / "Reject all" never include a colleague's change (PR C). */
  const ownWaiting = waiting.filter((r) => !r.forOwner);
  return { rows, failed, waiting, ownWaiting, busy, working, bulk, clearBulk: () => setBulk(null), load, decide, decideAll, repropose, resume, retry };
}
