// Settings › AI Connector (docs/plans/mcp-connector.md; owner approved the design
// 2026-11-25; redesigned 2026-12-16 from Claude Design Main.dc.html). Backed by
// /api/mcp-admin. Header with two status chips, then four tabs:
//   Approvals       every signed-in person: their own AI changes waiting for
//                   Approve (#ai-approvals; the top-bar badge and the link the
//                   AI gives open this tab), filter, Approve all / Reject all.
//   AI permissions  Super Admin only: presets, main switch, Off / Normal /
//                   + High-risk per module and per group (AiConnectorModules).
//   Connect         how to connect, the URL + Copy, my connected apps, request
//                   access, my morning brief; Super Admin: access requests,
//                   connected people (Disconnect) and who may connect.
//   Activity        AI changes (the changes the AI made, with Undo for 7 days —
//                   AiConnectorChanges — then everything it looked up and did;
//                   own rows for staff, everyone's for Super Admin), Wrong answers (own /
//                   everyone's) and Usage & checks (Super Admin: stats, speed,
//                   leak check, questions with no guide).
// No capability of the earlier page was dropped; each moved into a tab.
import { humanizeError, serverWords } from "@/lib/humanize-error";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { AI_APPROVALS_MOBILE_HREF, isPhoneViewport, niceModule } from "@/lib/ai-approvals";
import { AiBriefSettings } from "./AiBriefSettings";
import { AlertsCard, MyAlertsCard } from "./AiConnectorAlerts";
import { AiConnectorPermissions, type Plan } from "./AiConnectorModules";
import type { SwitchSet } from "@/lib/ai-switch-many";
import { AiConnectorApprovals } from "./AiConnectorApprovals";
import { AiConnectorChanges } from "./AiConnectorChanges";
import { AiWeeklyReportCard } from "./AiWeeklyReportCard";
import { usePicks } from "./ai-pick";
import { PickAllBox, PickAllLine, PickBar, PickBox } from "./AiPickParts";

type Conn = { tokenId: string; userId: string; name: string; role: string; app: string; connectedAt: string; lastUsedAt: string | null; callsWeek?: number };
type Call = { at: string; userId: string; name: string; app: string; tool: string; target: string; ok: boolean; status: number; note: string };
type Limits = { perMinute: number };
type Latency = { tool: string; calls: number; p50: number; p95: number; max: number; cached: number };
type Me = {
  allowed: boolean;
  isSuperAdmin: boolean;
  actionsEnabled?: boolean;
  myChangeModules?: string[];
  limits?: Limits;
  connectorUrl: string;
  connections: Conn[];
  calls: Call[];
  pendingRequestAt: string | null;
};
type Overview = {
  connectorUrl: string;
  actionsEnabled?: boolean;
  plan?: Plan;
  limits?: Limits;
  latency?: { last24h: Latency[]; previous7d: Latency[] };
  stats: { allowed: number; connectedPeople: number; connectedApps: Record<string, number>; callsToday: number; refusedToday: number };
  connections: Conn[];
  allowed: { userId: string; name: string; role: string; approvedAt: string }[];
  requests: { id: string; userId: string; name: string; role: string; reason: string; at: string }[];
  calls: Call[];
  noGuide?: { tool: string; question: string; count: number; lastAt: string }[];
};
type WrongAnswer = { id: string; at: string; staffId: string; name: string; kind: string; metricId: string; question: string; mcpValue: string; staffValue: string; status: string; ticket: string };
type Tab = "approvals" | "perms" | "connect" | "activity";
const TAB_HASH: Record<Tab, string> = { approvals: "#ai-approvals", perms: "#ai-permissions", connect: "#ai-connect", activity: "#ai-activity" };
/** On a phone the approvals have their own screen (/m/ai-approvals), so this page opens on Connect there. */
const homeTab = (): Tab => (isPhoneViewport() ? "connect" : "approvals");
const tabFromHash = (h: string): Tab => (Object.entries(TAB_HASH).find(([, v]) => v === h)?.[0] as Tab | undefined) ?? homeTab();
type UserOpt = { id: string; name: string };

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const CARD = "rounded-xl border border-[#E6E1D6] bg-white";
const BTN = `inline-flex h-10 items-center justify-center rounded-lg px-4 text-sm font-semibold ${FOCUS}`;
const PRIMARY = `${BTN} bg-[#6B5C32] text-white hover:bg-[#574A27] disabled:opacity-50`;
const SECONDARY = `${BTN} border border-[#D9D4C7] bg-white text-[#1F1D1A] hover:bg-[#FAF8F3]`;
const DANGER = `inline-flex h-9 items-center rounded-lg border border-[#F1C7C2] bg-white px-3 text-[13px] font-semibold text-[#B42318] hover:bg-[#FDECEA] ${FOCUS}`;
const TH = "px-3 py-2.5 text-left text-xs font-semibold text-[#55534E]";
const TD = "px-3 py-3 align-top";

function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuala_Lumpur" });
}
function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuala_Lumpur" });
}

/** The quick answers, in words (round 3 added inventory → daily brief). */
const TOOL_WORDS: Record<string, string> = {
  sales_summary: "Sales summary",
  production_summary: "Production summary",
  order_backlog: "Order backlog",
  receivables_summary: "Who owes us (receivables)",
  material_shortages: "Material shortages",
  inventory_summary: "Low / negative stock",
  purchasing_summary: "Purchasing summary",
  payables_summary: "What we owe suppliers",
  so_overdue: "Overdue sales orders",
  deliveries_due: "Deliveries due",
  production_late: "Late production orders",
  attendance_today: "Who is away today",
  daily_brief: "Daily brief",
  data_gaps: "Data gaps to fill",
};

/** What the AI looked up, in words. */
function lookedUp(c: Call): string {
  if (c.tool === "whoami") return "Checked who it is connected as";
  if (c.tool === "list_modules") return "Listed the modules it may read";
  if (c.tool === "list_endpoints") return `Listed endpoints in ${c.target}`;
  if (c.tool === "search") return `Searched ${c.target.replace(/^\/api\/search\?q=/, "“").replace(/$/, "”")}`;
  if (c.tool === "get_pdf") return `PDF ${c.target.replace(/^pdf:/, "").replace(":", " ")}`;
  if (c.tool === "erp_link") return `Link to ${c.target.replace(":", " ")}`;
  if (c.tool === "document_flow") return `Document flow of ${c.target.replace(/^flow:/, "")}`;
  // AI actions (meetings, email): the log names who / what about, never an email body.
  if (c.tool === "propose_meeting" || c.tool === "propose_email") return `Proposed ${c.target.replace(/^propose:/, "")}`;
  if (c.tool === "confirm_action") return `Confirmed ${c.target.replace(/^confirm:/, "")}`;
  if (c.tool === "cancel_action") return "Cancelled a proposal";
  if (c.target === "rate-limited") return `${TOOL_WORDS[c.tool] ?? c.tool} (over the limit)`;
  if (c.tool === "export_excel") return `Excel export of ${c.target.replace(/^export:/, "").replace(/ rows=(d+)/, " ($1 rows)")}`;
  if (TOOL_WORDS[c.tool]) return TOOL_WORDS[c.tool];
  return c.target || c.tool;
}
function result(c: Call): { label: string; cls: string } {
  if (c.ok && c.tool === "confirm_action") return { label: "Done", cls: "bg-[#E7F3EC] text-[#1E6B3F]" };
  if (c.ok && (c.tool === "propose_meeting" || c.tool === "propose_email")) return { label: "Waiting for yes", cls: "bg-[#F3EEDF] text-[#6B5A2E]" };
  if (c.ok && c.tool === "propose_from_document" && c.note) return { label: "Not submitted", cls: "bg-[#F3EEDF] text-[#6B5A2E]" };
  const hidden = c.note.split(",").some((x) => x && x !== "cached");
  if (c.ok) return { label: hidden ? "Answered (fields hidden)" : "Answered", cls: "bg-[#E7F3EC] text-[#1E6B3F]" };
  if (c.status === 403) return { label: "No permission", cls: "bg-[#FDECEA] text-[#B42318]" };
  if (c.status === 429) return { label: "Over the limit", cls: "bg-[#F3EEDF] text-[#6B5A2E]" };
  return { label: "Failed", cls: "bg-[#F3F4F6] text-[#55534E]" };
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const j = (await r.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r.ok || !j || j.success === false) throw new Error(serverWords(j?.error, r.status));
  return j.data as T;
}

function CallsTable({ calls, showWho }: { calls: Call[]; showWho: boolean }) {
  if (calls.length === 0) return <p className="px-5 py-6 text-sm text-[#6B6B66]">Nothing looked up yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-sm">
        <thead>
          <tr className="bg-[#FAF8F3]">
            <th className={TH}>Time</th>
            {showWho && <th className={TH}>Person</th>}
            <th className={TH}>App</th>
            <th className={TH}>What the AI looked up</th>
            <th className={`${TH} text-right`}>Result</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((c, i) => {
            const r = result(c);
            return (
              <tr key={i} className="border-t border-[#EFEBE2]">
                <td className={`${TD} whitespace-nowrap text-[#55534E] tabular-nums`}>{clock(c.at)}</td>
                {showWho && <td className={`${TD} whitespace-nowrap font-semibold`}>{c.name || c.userId}</td>}
                <td className={`${TD} text-[#55534E]`}>{c.app}</td>
                <td className={`${TD} break-all`}>{lookedUp(c)}</td>
                <td className={`${TD} text-right`}>
                  <span className={`inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-bold ${r.cls}`}>{r.label}</span>
                  {!c.ok && c.note && <span className="mt-1 block text-left text-xs text-[#55534E]">{c.note}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function HowTo({ url }: { url: string }) {
  const [app, setApp] = useState<"claude" | "chatgpt">("claude");
  const steps =
    app === "claude"
      ? [
          ["Open Claude settings", "In Claude (web, desktop or phone): Settings › Connectors. On a company plan the admin may already have added “Hookka ERP”."],
          ["Add the connector (if it is not listed)", "Click “Add custom connector”, name it Hookka ERP and paste the connector URL above."],
          ["Click Connect and sign in", "A Hookka ERP page opens. Sign in with YOUR ERP username and password (Claude never sees them)."],
          ["Press Allow", "The page shows the AI may only read Hookka ERP as you. Press Allow — you return to Claude."],
          ["Ask in your own words", "In a new chat, switch Hookka ERP on in the tools menu, then ask — Chinese, Malay or English."],
        ]
      : [
          ["Open ChatGPT settings", "In ChatGPT: Settings › Connectors (on some plans: Apps). On a company plan the admin may already have added “Hookka ERP”."],
          ["Create the connector", "Choose Create / Add custom connector, name it Hookka ERP, authentication OAuth, and paste the connector URL above."],
          ["Sign in", "A Hookka ERP page opens. Sign in with YOUR ERP username and password (ChatGPT never sees them)."],
          ["Press Allow", "The page shows the AI may only read Hookka ERP as you. Press Allow — you return to ChatGPT."],
          ["Ask in your own words", "In a new chat, pick Hookka ERP from the tools / connectors menu, then ask."],
        ];
  return (
    <section className={`${CARD} p-5`} aria-labelledby="howto">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="howto" className="text-base font-bold">How to connect</h2>
        <div role="tablist" aria-label="AI app" className="inline-flex gap-[3px] rounded-[10px] border border-[#E5E1D6] bg-[#EFEBE2] p-[3px]">
          {(["claude", "chatgpt"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={app === k}
              onClick={() => setApp(k)}
              className={`h-9 rounded-lg px-4 text-sm font-semibold ${FOCUS} ${app === k ? "bg-white shadow-[0_1px_2px_rgba(17,24,39,.10),0_0_0_1px_rgba(17,24,39,.06)]" : ""}`}
            >
              {k === "claude" ? "Claude" : "ChatGPT"}
            </button>
          ))}
        </div>
      </div>
      <ol className="mt-4 space-y-3">
        {steps.map(([t, b], i) => (
          <li key={t} className="flex gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#6B5C32] text-sm font-bold text-white">{i + 1}</span>
            <div className="min-w-0">
              <div className="text-sm font-semibold">{t}</div>
              <div className="text-sm text-[#55534E]">{b}</div>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-xs text-[#6B6B66] break-all">Connector link: {url}</p>
    </section>
  );
}


/** Super Admin: how fast each tool answers — the last 24 h against the 7 days before (from the question log). */
function LatencyCard({ latency }: { latency: { last24h: Latency[]; previous7d: Latency[] } }) {
  const prev = new Map(latency.previous7d.map((r) => [r.tool, r]));
  const tools = [...new Set([...latency.last24h.map((r) => r.tool), ...latency.previous7d.map((r) => r.tool)])];
  const s = (ms: number | undefined) => (ms === undefined ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);
  return (
    <section className={`${CARD} overflow-hidden`} aria-labelledby="speed">
      <div className="border-b border-[#EFEBE2] px-5 py-4">
        <h2 id="speed" className="text-base font-bold">Answer speed</h2>
        <p className="text-[13px] text-[#55534E]">Typical (median) and slow (95th percentile) time per tool: the last 24 hours against the 7 days before. The same question asked again within 30 seconds gets the answer already read.</p>
      </div>
      {tools.length === 0 ? (
        <p className="px-5 py-4 text-sm text-[#6B6B66]">No questions yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className="bg-[#FAF8F3]">
                <th className={TH}>Tool</th>
                <th className={`${TH} text-right`}>Questions (24 h)</th>
                <th className={`${TH} text-right`}>Typical (24 h)</th>
                <th className={`${TH} text-right`}>Slow (24 h)</th>
                <th className={`${TH} text-right`}>Typical (7 days before)</th>
                <th className={`${TH} text-right`}>Slow (7 days before)</th>
              </tr>
            </thead>
            <tbody>
              {tools.map((t) => {
                const now = latency.last24h.find((r) => r.tool === t);
                const before = prev.get(t);
                return (
                  <tr key={t} className="border-t border-[#EFEBE2]">
                    <td className={TD}>{TOOL_WORDS[t] ?? t}</td>
                    <td className={`${TD} text-right tabular-nums`}>{now?.calls ?? 0}</td>
                    <td className={`${TD} text-right tabular-nums`}>{s(now?.p50)}</td>
                    <td className={`${TD} text-right tabular-nums`}>{s(now?.p95)}</td>
                    <td className={`${TD} text-right tabular-nums text-[#55534E]`}>{s(before?.p50)}</td>
                    <td className={`${TD} text-right tabular-nums text-[#55534E]`}>{s(before?.p95)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

type LeakRow = { path: string; outcome: "opened" | "refused" | "error"; status: string; hidden: string[]; kept: string[]; keptExpected: boolean };

/** Super Admin: run the AI's read path as one approved account, field names only. */
function LeakCheck({ people }: { people: { userId: string; name: string; role: string }[] }) {
  const [who, setWho] = useState("");
  const [rows, setRows] = useState<LeakRow[]>([]);
  const [prog, setProg] = useState<{ done: number; total: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const staff = people.filter((p) => !["SUPER_ADMIN", "ADMIN"].includes((p.role || "").toUpperCase()));

  const run = async () => {
    setRunning(true);
    setErr(null);
    setRows([]);
    setProg(null);
    try {
      let offset = 0;
      const all: LeakRow[] = [];
      for (let guard = 0; guard < 200; guard++) {
        const d = await api<{ total: number; next: number; done: boolean; rows: LeakRow[] }>("/api/mcp-admin/admin/leak-check", {
          method: "POST",
          body: JSON.stringify({ userId: who, offset }),
        });
        all.push(...d.rows);
        setRows([...all]);
        setProg({ done: d.next, total: d.total });
        if (d.done) break;
        offset = d.next;
      }
    } catch (e) {
      setErr(humanizeError(e));
    } finally {
      setRunning(false);
    }
  };

  const opened = rows.filter((r) => r.outcome === "opened");
  const refused = rows.filter((r) => r.outcome === "refused").length;
  const errors = rows.filter((r) => r.outcome === "error").length;
  const review = opened.filter((r) => r.kept.length > 0 && !r.keptExpected);

  return (
    <section className={`${CARD} overflow-hidden`} aria-labelledby="leak">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEBE2] px-5 py-4">
        <div>
          <h2 id="leak" className="text-base font-bold">Leak check</h2>
          <p className="text-[13px] text-[#55534E]">Runs what the AI would read as this person over every module. Shows field names only, never values.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="leakwho" className="sr-only">Account</label>
          <select id="leakwho" value={who} onChange={(e) => setWho(e.target.value)} className={`h-9 rounded-lg border border-[#D9D4C7] bg-white px-2 text-sm ${FOCUS}`}>
            <option value="">Choose an approved staff account…</option>
            {staff.map((p) => (
              <option key={p.userId} value={p.userId}>{p.name} · {p.role}</option>
            ))}
          </select>
          <button type="button" className={PRIMARY} disabled={!who || running} onClick={() => void run()}>
            {running ? "Checking…" : "Run check"}
          </button>
        </div>
      </div>
      {err && <p className="px-5 py-3 text-sm text-[#B42318]">{err}</p>}
      {prog && (
        <div className="grid grid-cols-2 gap-3 px-5 py-4 sm:grid-cols-4">
          {[
            ["Checked", `${prog.done} / ${prog.total}`, ""],
            ["Opened", String(opened.length), ""],
            ["Refused", String(refused), "no permission — correct"],
            ["To review", String(review.length), "money / people fields kept outside a money module"],
          ].map(([l, v, sub]) => (
            <div key={l} className="rounded-lg border border-[#EFEBE2] bg-[#FAF8F3] p-3">
              <div className="text-xs text-[#6B6B66]">{l}</div>
              <div className={`text-xl font-bold ${l === "To review" && v !== "0" ? "text-[#B42318]" : ""}`}>{v}</div>
              {sub && <div className="text-[11px] text-[#6B6B66]">{sub}</div>}
            </div>
          ))}
          {errors > 0 && <div className="col-span-full text-xs text-[#6B6B66]">{errors} request(s) came back with an error (usually a missing filter) — not a leak.</div>}
        </div>
      )}
      {opened.length > 0 && (
        <div className="overflow-x-auto border-t border-[#EFEBE2]">
          <table className="w-full min-w-[760px] border-collapse text-sm">
            <thead>
              <tr className="bg-[#FAF8F3]">
                <th className={TH}>Endpoint (opened)</th>
                <th className={TH}>Hidden from this person</th>
                <th className={TH}>Money / people fields still shown</th>
              </tr>
            </thead>
            <tbody>
              {opened.map((r) => (
                <tr key={r.path} className="border-t border-[#EFEBE2]">
                  <td className={`${TD} font-mono text-[12px]`}>{r.path}</td>
                  <td className={`${TD} text-[#55534E]`}>{r.hidden.join(", ") || "—"}</td>
                  <td className={TD}>
                    {r.kept.length === 0 ? (
                      <span className="text-[#6B6B66]">—</span>
                    ) : (
                      <span className={r.keptExpected ? "text-[#55534E]" : "font-semibold text-[#B42318]"}>
                        {r.kept.join(", ")}
                        {r.keptExpected ? " (money document — expected)" : ""}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function AiConnectorPage() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [me, setMe] = useState<Me | null>(null);
  const [ov, setOv] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const [users, setUsers] = useState<UserOpt[]>([]);
  const [grantId, setGrantId] = useState("");
  const [copied, setCopied] = useState(false);
  const [tab, setTabState] = useState<Tab>(() => tabFromHash(window.location.hash));
  const [sub, setSub] = useState<"changes" | "wrong" | "usage">("changes");
  const [waitingCount, setWaitingCount] = useState(0);
  const [wrong, setWrong] = useState<WrongAnswer[] | null>(null);
  const picksOf = usePicks();

  // The approval link opens the phone screen on a phone, this tab elsewhere.
  useEffect(() => {
    if (window.location.hash === "#ai-approvals" && isPhoneViewport()) navigate(AI_APPROVALS_MOBILE_HREF, { replace: true });
  }, [navigate]);
  // The top-bar badge (and any #ai-… link) switches tab while the page is open:
  // every router navigation has a new key, even to the same hash.
  const location = useLocation();
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- follows the URL the router just navigated to
    if (location.hash) setTabState(tabFromHash(location.hash));
  }, [location.key, location.hash]);
  const setTab = (t: Tab) => {
    if (t === "approvals" && isPhoneViewport()) return navigate(AI_APPROVALS_MOBILE_HREF);
    setTabState(t);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${TAB_HASH[t]}`);
  };

  const load = useCallback(async () => {
    try {
      const m = await api<Me>("/api/mcp-admin/me");
      setMe(m);
      if (m.isSuperAdmin) setOv(await api<Overview>(`/api/mcp-admin/admin/overview${who ? `?userId=${encodeURIComponent(who)}` : ""}`));
      setErr(null);
    } catch (e) {
      setErr(humanizeError(e));
    }
  }, [who]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open / when the person filter changes; state is set after the await
    void load();
  }, [load]);
  useEffect(() => {
    if (!me?.isSuperAdmin) return;
    void fetch("/api/users", { credentials: "include" })
      .then((r) => r.json())
      .then((raw: unknown) => {
        const j = raw as { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const rows = Array.isArray(j) ? j : j.data ?? [];
        setUsers(
          rows
            .filter((u) => u.isActive === undefined || Number(u.isActive) === 1 || u.isActive === true)
            .map((u) => ({ id: String(u.id), name: String(u.displayName ?? u.email ?? u.id) }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      })
      .catch(() => setUsers([]));
  }, [me?.isSuperAdmin]);
  useEffect(() => {
    if (tab !== "activity" || sub !== "wrong" || wrong) return;
    void api<{ rows: WrongAnswer[] }>("/api/mcp-admin/me/wrong-answers").then(
      (d) => setWrong(d.rows),
      () => setWrong([]),
    );
  }, [tab, sub, wrong]);

  /** false = refused, nothing was saved. */
  const act = async (fn: () => Promise<unknown>, ok: string): Promise<boolean> => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
      return true;
    } catch (e) {
      toast.error(humanizeError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** One call for all the ticked ones: the server does all of them or none. */
  const send = (url: string, body: object, ok: string) => act(() => api(url, { method: "POST", body: JSON.stringify(body) }), ok);
  const applySwitches = (body: { switches?: SwitchSet[]; preset?: string }, what: string) =>
    act(() => api("/api/mcp-admin/admin/switches", { method: "POST", body: JSON.stringify(body) }), what);

  const url = ov?.connectorUrl ?? me?.connectorUrl ?? "";
  const appsLine = useMemo(() => Object.entries(ov?.stats.connectedApps ?? {}).map(([k, v]) => `${v} ${k}`).join(" · "), [ov]);

  if (err) return <div className="p-6 text-sm text-[#B42318]">Could not load AI Connector: {err}</div>;
  if (!me) return <div className="p-6 text-sm text-[#6B6B66]">Loading…</div>;

  const admin = me.isSuperAdmin;
  const myApps = picksOf("my-apps", me.connections.map((c) => c.tokenId));
  const requests = picksOf("requests", (ov?.requests ?? []).map((r) => r.id));
  const apps = picksOf("apps", (ov?.connections ?? []).map((c) => c.tokenId), { table: true });
  const people = picksOf("people", (ov?.allowed ?? []).map((a) => a.userId));
  const appLine = (c: Conn) => `${c.name || c.userId}: ${c.app}`;
  const askedBy = (ov?.requests ?? []).filter((r) => requests.picked.has(r.id));
  const several = (n: number, one: string) => `${n} ${n === 1 ? one : one === "person" ? "people" : `${one}s`}`;
  const mainOn = !!(ov?.plan?.main ?? me.actionsEnabled);
  const plan = ov?.plan;
  const modulesChip = admin
    ? plan
      ? `${plan.rows.filter((r) => r.level !== "off").length} of ${plan.rows.length} modules can change`
      : ""
    : (me.myChangeModules ?? []).length
      ? `You can change: ${(me.myChangeModules ?? []).map(niceModule).join(", ")}`
      : "You can change: nothing yet";
  const tabs: [Tab, string][] = ([["approvals", "Approvals"], ["perms", "AI permissions"], ["connect", "Connect"], ["activity", "Activity"]] as [Tab, string][]).filter(([k]) => admin || k !== "perms");
  const shownTab: Tab = !admin && tab === "perms" ? homeTab() : tab;
  const subs: ["changes" | "wrong" | "usage", string][] = ([["changes", "AI changes"], ["wrong", "Wrong answers"], ["usage", "Usage & checks"]] as ["changes" | "wrong" | "usage", string][]).filter(([k]) => admin || k !== "usage");
  const shownSub = !admin && sub === "usage" ? "changes" : sub;

  return (
    <div className="mx-auto max-w-[1216px] space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-[360px]">
          <PageHeader title="AI Connector" subtitle="Claude works with each person's own Hookka access. Nothing changes without a yes." />
        </div>
        <div className="flex flex-wrap gap-2" aria-label="Status">
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${mainOn ? "bg-[#16A34A]/10 text-[#15803D]" : "bg-[#F7F5F0] text-[#5A5550]"}`}>
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${mainOn ? "bg-[#15803D]" : "bg-[#5A5550]"}`} />
            {mainOn ? "AI changes on" : "Read-only"}
          </span>
          {modulesChip && <span className="rounded-full bg-[#6B5C32]/10 px-2.5 py-1 text-xs font-semibold text-[#6B5C32]">{modulesChip}</span>}
        </div>
      </div>

      <div role="tablist" aria-label="AI Connector sections" className="flex gap-6 overflow-x-auto border-b border-[#E2DDD8]">
        {tabs.map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            id={`ai-tab-${k}`}
            aria-selected={shownTab === k}
            aria-controls={`ai-panel-${k}`}
            onClick={() => setTab(k)}
            className={`flex h-11 items-center gap-1.5 whitespace-nowrap px-1 text-sm font-semibold ${FOCUS} ${shownTab === k ? "text-[#1F1D1B] shadow-[inset_0_-3px_0_#6B5C32]" : "text-[#5A5550]"}`}
          >
            {label}
            {k === "approvals" && waitingCount > 0 && (
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[#D97706] px-1.5 text-[11px] font-bold text-white" aria-label={`${waitingCount} waiting`}>
                {waitingCount}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Approvals stays mounted so the tab's count bubble is always right. */}
      <div role="tabpanel" id="ai-panel-approvals" aria-labelledby="ai-tab-approvals" hidden={shownTab !== "approvals"}>
        <AiConnectorApprovals onCount={setWaitingCount} admin={admin} />
      </div>

      {shownTab === "perms" && admin && (
        <div role="tabpanel" id="ai-panel-perms" aria-labelledby="ai-tab-perms" className="space-y-5">
          {plan ? (
            <AiConnectorPermissions
              plan={plan}
              busy={busy}
              onApply={(switches, what) => applySwitches({ switches }, what)}
              onPreset={(preset) => applySwitches({ preset }, preset === "read" ? "Read-only set" : preset === "everyday" ? "Everyday set" : "Full access set")}
              onMain={(on) => act(() => api("/api/mcp-admin/admin/actions", { method: "POST", body: JSON.stringify({ enabled: on }) }), on ? "AI changes switched on" : "AI changes switched off")}
            />
          ) : (
            <p className="text-sm text-[#6B6B66]">Loading…</p>
          )}
          <AlertsCard />
        </div>
      )}

      {shownTab === "connect" && (
        <div role="tabpanel" id="ai-panel-connect" aria-labelledby="ai-tab-connect" className="space-y-5">
          <section className={`${CARD} flex flex-wrap items-center justify-between gap-4 p-5`}>
            <div className="min-w-0 flex-1 basis-[420px] space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-[#6B6B66]">Connector link — paste this into Claude or ChatGPT</div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all rounded-lg border border-[#E6E1D6] bg-[#F6F4EF] px-3 py-2 font-mono text-[15px]">{url}</code>
                <button
                  type="button"
                  className={SECONDARY}
                  onClick={() => {
                    void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => setCopied(false));
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 text-xs font-bold">
              <span className="rounded-full bg-[#E7F3EC] px-3 py-1.5 text-[#1E6B3F]">{me.actionsEnabled ? "READS + CONFIRMED ACTIONS" : "READ-ONLY"}</span>
              <span className="rounded-full bg-[#E8F0F8] px-3 py-1.5 text-[#1F4E6B]">OWN PERMISSIONS</span>
              <span className="rounded-full bg-[#F3EEDF] px-3 py-1.5 text-[#6B5A2E]">EVERY QUESTION LOGGED</span>
            </div>
          </section>

          {!admin && !me.allowed && (
            <section className="rounded-xl border border-[#EADFC2] bg-[#FBF7EC] p-5">
              <h2 className="text-base font-bold">AI Connector is not turned on for your account</h2>
              {me.pendingRequestAt ? (
                <p className="mt-1 text-sm text-[#4A3E1F]">Request sent {when(me.pendingRequestAt)} — waiting for approval. You will get a notification.</p>
              ) : (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <label htmlFor="why" className="sr-only">Why do you need it?</label>
                  <input
                    id="why"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="What will you ask? (optional)"
                    className={`h-10 min-w-0 flex-1 basis-[260px] rounded-lg border border-[#D9D4C7] bg-white px-3 text-sm ${FOCUS}`}
                  />
                  <button type="button" disabled={busy} className={PRIMARY} onClick={() => act(() => api("/api/mcp-admin/me/request", { method: "POST", body: JSON.stringify({ reason }) }), "Request sent")}>
                    Request access
                  </button>
                </div>
              )}
            </section>
          )}

          {(me.allowed || admin) && <HowTo url={url} />}

          {(me.allowed || admin) && (
            <section className={`${CARD} overflow-hidden`}>
              <div className="border-b border-[#EFEBE2] px-5 py-4">
                <h2 className="text-base font-bold">My connected apps</h2>
              </div>
              <PickAllLine pick={myApps} busy={busy} />
              <PickBar
                pick={myApps}
                noun="app"
                busy={busy}
                actions={[
                  {
                    label: "Disconnect",
                    ask: () => ({ title: `Disconnect ${several(myApps.picked.size, "app")}?`, lines: me.connections.filter((c) => myApps.picked.has(c.tokenId)).map((c) => `${c.app}, last used ${when(c.lastUsedAt)}`), notes: ["Each is signed out at once. You can connect it again."], yes: `Yes, disconnect ${myApps.picked.size}`, danger: true }),
                    run: () => send("/api/mcp-admin/me/revoke", { tokenIds: [...myApps.picked] }, `${several(myApps.picked.size, "app")} disconnected`),
                  },
                ]}
              />
              {me.connections.length === 0 ? (
                <p className="px-5 py-4 text-sm text-[#6B6B66]">No app connected yet — follow “How to connect” above.</p>
              ) : (
                me.connections.map((c) => (
                  <div key={c.tokenId} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EFEBE2] px-5 py-4 first:border-t-0">
                    <PickBox pick={myApps} id={c.tokenId} name={c.app} busy={busy} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[15px] font-semibold">{c.app}</div>
                      <div className="text-[13px] text-[#6B6B66]">Connected {when(c.connectedAt)} · last used {when(c.lastUsedAt)}</div>
                    </div>
                    <button type="button" disabled={busy} className={DANGER} onClick={() => act(() => api("/api/mcp-admin/me/revoke", { method: "POST", body: JSON.stringify({ tokenId: c.tokenId }) }), "Disconnected")}>
                      Disconnect
                    </button>
                  </div>
                ))
              )}
            </section>
          )}

          <MyAlertsCard />

          {(me.allowed || admin) && <AiBriefSettings />}

          {admin && ov && (
            <section id="approve" className="overflow-hidden rounded-xl border border-[#EADFC2] bg-white">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEBE2] bg-[#FBF7EC] px-5 py-4">
                <h2 className="text-base font-bold">Access requests ({ov.requests.length})</h2>
                <span className="text-[13px] text-[#55534E]">Staff asking to connect Claude or ChatGPT to Hookka; you get a bell notification.</span>
              </div>
              {ov.requests.length === 0 && <p className="px-5 py-4 text-sm text-[#6B6B66]">No requests waiting.</p>}
              <PickAllLine pick={requests} busy={busy} />
              <PickBar
                pick={requests}
                noun="request"
                busy={busy}
                actions={(["reject", "approve"] as const).map((decision) => ({
                  label: decision === "approve" ? "Approve" : "Reject",
                  ask: () => ({
                    title: `${decision === "approve" ? "Approve" : "Reject"} ${several(askedBy.length, "request")}?`,
                    lines: askedBy.map((r) => `${r.name} · ${r.role}`),
                    notes: [decision === "approve" ? "Each may then connect Claude or ChatGPT, and sees the same as their ERP login." : "Nobody gets access. Each person is told, and can ask again."],
                    yes: `Yes, ${decision} ${askedBy.length}`,
                  }),
                  run: () => send("/api/mcp-admin/admin/requests/decide", { ids: askedBy.map((r) => r.id), decision }, `${several(askedBy.length, "request")} ${decision === "approve" ? "approved" : "rejected"}`),
                }))}
              />
              {ov.requests.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EFEBE2] px-5 py-3.5 first:border-t-0">
                  <PickBox pick={requests} id={r.id} name={r.name} busy={busy} />
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-semibold">
                      {r.name} <span className="font-normal text-[#6B6B66]">· {r.role}</span>
                    </div>
                    <div className="text-[13px] text-[#55534E]">
                      Asked {when(r.at)}
                      {r.reason ? ` · “${r.reason}”` : ""}
                    </div>
                    <div className="text-xs text-[#6B6B66]">Will see the same as their ERP login.</div>
                  </div>
                  <div className="flex gap-2">
                    <button type="button" disabled={busy} className={PRIMARY} onClick={() => act(() => api(`/api/mcp-admin/admin/requests/${r.id}/approve`, { method: "POST", body: "{}" }), `${r.name} approved`)}>
                      Approve
                    </button>
                    <button type="button" disabled={busy} className={SECONDARY} onClick={() => act(() => api(`/api/mcp-admin/admin/requests/${r.id}/reject`, { method: "POST", body: "{}" }), `${r.name} rejected`)}>
                      Reject
                    </button>
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2 border-t border-[#EFEBE2] px-5 py-3 text-[13px] text-[#55534E]">
                <label htmlFor="grant" className="font-semibold text-[#1F1D1A]">Turn on for someone without a request:</label>
                <select id="grant" value={grantId} onChange={(e) => setGrantId(e.target.value)} className={`h-9 max-w-full rounded-lg border border-[#D9D4C7] bg-white px-2 text-sm ${FOCUS}`}>
                  <option value="">Choose a person…</option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>{u.name}</option>
                  ))}
                </select>
                <button type="button" disabled={busy || !grantId} className={PRIMARY} onClick={() => act(() => api("/api/mcp-admin/admin/access", { method: "POST", body: JSON.stringify({ userId: grantId }) }), "Turned on")}>
                  Turn on
                </button>
              </div>
            </section>
          )}

          {admin && ov && (
            <section className={`${CARD} overflow-hidden`}>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEBE2] px-5 py-4">
                <h2 className="text-base font-bold">Connected people</h2>
                <span className="text-[13px] text-[#6B6B66]">Disconnect signs that app out at once. Remove access to stop a person for good.</span>
              </div>
              <PickBar
                pick={apps}
                noun="app"
                busy={busy}
                actions={[
                  {
                    label: "Disconnect",
                    ask: () => ({ title: `Disconnect ${several(apps.picked.size, "app")}?`, lines: ov.connections.filter((c) => apps.picked.has(c.tokenId)).map(appLine), notes: ["Each is signed out at once. The person may connect it again while they have access."], yes: `Yes, disconnect ${apps.picked.size}`, danger: true }),
                    run: () => send("/api/mcp-admin/admin/revoke", { tokenIds: [...apps.picked] }, `${several(apps.picked.size, "app")} disconnected`),
                  },
                ]}
              />
              {ov.connections.length === 0 ? (
                <p className="px-5 py-4 text-sm text-[#6B6B66]">Nobody is connected yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] border-collapse text-sm">
                    <thead>
                      <tr className="bg-[#FAF8F3]">
                        {apps.offer && <th className={`${TH} w-9`}><PickAllBox pick={apps} busy={busy} label="Select all" /></th>}
                        <th className={TH}>Person</th>
                        <th className={TH}>Role</th>
                        <th className={TH}>App</th>
                        <th className={TH}>Connected</th>
                        <th className={TH}>Last used</th>
                        <th className={`${TH} text-right`}>Questions (7 days)</th>
                        <th className={TH}><span className="sr-only">Action</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {ov.connections.map((c) => (
                        <tr key={c.tokenId} className="border-t border-[#EFEBE2]">
                          {apps.offer && <td className={TD}><PickBox pick={apps} id={c.tokenId} name={appLine(c)} busy={busy} /></td>}
                          <td className={`${TD} font-semibold`}>{c.name || c.userId}</td>
                          <td className={`${TD} text-[#55534E]`}>{c.role}</td>
                          <td className={TD}><span className="rounded-md bg-[#F3EEDF] px-2 py-0.5 text-xs font-semibold text-[#4A3E1F]">{c.app}</span></td>
                          <td className={`${TD} text-[#55534E]`}>{when(c.connectedAt)}</td>
                          <td className={`${TD} text-[#55534E]`}>{when(c.lastUsedAt)}</td>
                          <td className={`${TD} text-right tabular-nums`}>{c.callsWeek ?? 0}</td>
                          <td className={`${TD} text-right`}>
                            <button type="button" disabled={busy} className={DANGER} onClick={() => act(() => api("/api/mcp-admin/admin/revoke", { method: "POST", body: JSON.stringify({ tokenId: c.tokenId }) }), "Disconnected")}>
                              Disconnect
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {ov.allowed.length > 0 && (
                <div className="border-t border-[#EFEBE2] px-5 py-3">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-[#6B6B66]">Allowed to connect</div>
                  <div className="-mx-5 mb-2">
                    <PickAllLine pick={people} busy={busy} />
                  </div>
                  <PickBar
                    pick={people}
                    noun="account"
                    busy={busy}
                    actions={[
                      {
                        label: "Remove access",
                        ask: () => ({ title: `Remove access for ${several(people.picked.size, "person")}?`, lines: ov.allowed.filter((a) => people.picked.has(a.userId)).map((a) => `${a.name} · ${a.role}`), notes: ["Their apps are signed out at once. They can ask for access again."], yes: `Yes, remove ${people.picked.size}`, danger: true }),
                        run: () => send("/api/mcp-admin/admin/access/remove", { userIds: [...people.picked] }, `Access removed for ${several(people.picked.size, "person")}`),
                      },
                    ]}
                  />
                  <div className="flex flex-wrap gap-2">
                    {ov.allowed.map((a) => (
                      <span key={a.userId} className="inline-flex items-center gap-2 rounded-full border border-[#E6E1D6] bg-[#FAF8F3] py-1 pl-3 pr-1 text-sm">
                        <PickBox pick={people} id={a.userId} name={a.name} busy={busy} />
                        {a.name}
                        <button
                          type="button"
                          aria-label={`Remove access for ${a.name}`}
                          disabled={busy}
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold text-[#B42318] hover:bg-[#FDECEA] ${FOCUS}`}
                          onClick={() => act(() => api(`/api/mcp-admin/admin/access/${encodeURIComponent(a.userId)}`, { method: "DELETE" }), `Access removed for ${a.name}`)}
                        >
                          Remove
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {shownTab === "activity" && (
        <div role="tabpanel" id="ai-panel-activity" aria-labelledby="ai-tab-activity" className="flex flex-col gap-5">
          <div role="group" aria-label="Activity view" className="inline-flex gap-[3px] self-start rounded-[10px] border border-[#E5E1D6] bg-[#EFEBE2] p-[3px]">
            {subs.map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={shownSub === k}
                onClick={() => setSub(k)}
                className={`h-8 whitespace-nowrap rounded-[7px] px-3 text-[13px] font-semibold ${FOCUS} ${shownSub === k ? "bg-white text-[#1F1D1B] shadow-[0_1px_2px_rgba(17,24,39,.1),0_0_0_1px_rgba(17,24,39,.06)]" : "text-[#5A5550]"}`}
              >
                {label}
              </button>
            ))}
          </div>

          {shownSub === "changes" && <AiConnectorChanges admin={admin} who={who} />}

          {shownSub === "changes" && (
            <section className={`${CARD} overflow-hidden`}>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEBE2] px-5 py-4">
                <h2 className="text-base font-bold">{admin ? "Everything the AI looked up and did, for everyone" : "Everything the AI looked up and did for you"}</h2>
                {admin && ov && (
                  <label className="flex items-center gap-2 text-[13px] text-[#55534E]">
                    Person
                    <select value={who} onChange={(e) => setWho(e.target.value)} className={`h-9 rounded-lg border border-[#D9D4C7] bg-white px-2 text-sm ${FOCUS}`}>
                      <option value="">Everyone</option>
                      {[...new Map(ov.connections.map((c) => [c.userId, c.name])).entries()].map(([id, name]) => (
                        <option key={id} value={id}>{name || id}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <CallsTable calls={admin && ov ? ov.calls : me.calls} showWho={admin} />
            </section>
          )}

          {shownSub === "wrong" && (
            <section className={`${CARD} overflow-hidden`}>
              <div className="flex flex-wrap items-baseline gap-3 px-5 py-4">
                <h2 className="flex-1 text-base font-bold">Wrong answers reported</h2>
                <span className="text-[13px] text-[#5A5550]">Tell Claude &quot;that&apos;s wrong&quot; and it opens an IT Support ticket.{admin ? " Everyone's reports." : " Your own reports."}</span>
              </div>
              {!wrong && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
              {wrong && wrong.length === 0 && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">No wrong answers reported.</p>}
              {(wrong ?? []).map((w) => (
                <div key={w.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[#EFEBE2] px-5 py-3">
                  <div className="min-w-0 flex-1 basis-[360px]">
                    <div className="font-semibold">{w.question ? `“${w.question}”` : w.metricId || w.kind}</div>
                    <div className="text-xs text-[#5A5550]">
                      {[admin ? w.name || w.staffId : "", clock(w.at), w.metricId, w.mcpValue ? `AI said: ${w.mcpValue}` : "", w.staffValue ? `should be: ${w.staffValue}` : ""].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  <span className={`rounded-md px-2 py-0.5 text-xs font-bold ${w.status === "filed" ? "bg-[#D97706]/10 text-[#92400E]" : "bg-[#F7F5F0] text-[#5A5550]"}`}>{wrongStatus(w)}</span>
                </div>
              ))}
            </section>
          )}
          {shownSub === "wrong" && <AiWeeklyReportCard />}

          {shownSub === "usage" && admin && ov && (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {[
                  ["Allowed to connect", ov.stats.allowed, "people approved (you always may)"],
                  ["Connected now", ov.stats.connectedPeople, appsLine || "no apps yet"],
                  ["Questions today", ov.stats.callsToday, ov.limits ? `limit ${ov.limits.perMinute} a minute per person, no daily limit` : "ERP look-ups made"],
                  ["Refused (no permission)", ov.stats.refusedToday, "today"],
                ].map(([l, v, s]) => (
                  <div key={String(l)} className={`${CARD} space-y-1 p-4`}>
                    <div className="text-xs text-[#6B6B66]">{l}</div>
                    <div className={`text-2xl font-bold ${l === "Refused (no permission)" && Number(v) > 0 ? "text-[#B42318]" : ""}`}>{v}</div>
                    <div className="text-xs text-[#6B6B66]">{s}</div>
                  </div>
                ))}
              </div>
              {ov.latency && <LatencyCard latency={ov.latency} />}
              <LeakCheck people={ov.allowed} />
              <section className={`${CARD} overflow-hidden`} aria-labelledby="noguide">
                <div className="border-b border-[#EFEBE2] px-5 py-4">
                  <h2 id="noguide" className="text-base font-bold">Questions with no guide yet</h2>
                  <p className="mt-1 text-[13px] text-[#6B6B66]">Help questions (how to, errors, terms) the connector could not answer in the last 30 days — what to write next. Names, emails and numbers are removed.</p>
                </div>
                {(ov.noGuide ?? []).length === 0 ? (
                  <p className="px-5 py-4 text-sm text-[#6B6B66]">Every help question found a guide.</p>
                ) : (
                  <ul className="divide-y divide-[#EFEBE2]">
                    {(ov.noGuide ?? []).map((g) => (
                      <li key={`${g.tool}:${g.question}`} className="flex flex-wrap items-baseline justify-between gap-3 px-5 py-3 text-sm">
                        <span className="min-w-0 break-words">{g.question}</span>
                        <span className="shrink-0 text-[12px] text-[#6B6B66]">{g.tool} · {g.count}× · {g.lastAt.slice(0, 10)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      )}

      <p className="text-xs text-[#6B6B66]">
        {me.actionsEnabled
          ? "The AI reads with your permissions. It makes a change only after you confirm it, only where your admin switched that module on and your ERP permissions allow; high-risk changes also wait for your Approve here. Nothing is ever deleted through the AI."
          : "The AI can only read — it cannot create, change or delete anything."}{" "}
        Your admin can see what it looked up and did; the chat itself stays in Claude / ChatGPT.
        {me.limits ? ` Limit: ${me.limits.perMinute} questions a minute per person. There is no daily limit.` : ""}
      </p>
    </div>
  );
}

function wrongStatus(w: WrongAnswer): string {
  if (w.status === "filed") return w.ticket ? `IT ticket ${w.ticket}` : "IT ticket · open";
  if (w.status === "pending") return "Sending…";
  if (w.status === "refused") return "Daily limit reached";
  if (w.status === "hub_not_configured") return "Not sent — IT link not set up";
  return "Not sent";
}
