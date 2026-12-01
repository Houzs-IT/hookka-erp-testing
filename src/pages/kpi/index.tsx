// ---------------------------------------------------------------------------
// KPI — library, people, and one person's monthly card.
//
// Owner 2026-08-06, after using the first version: "我一定要先选他的名字、点
// assign KPI 才能看到现有的 KPI 吗？" No. That order was backwards — a target
// is decided by looking at the current number, so the current number has to be
// on the list before anyone is picked.
//
// Three tabs, and a Super Admin lands on Library:
//   Library — every KPI, its live company value, who holds it. Tick several,
//             assign them to several people in one go.
//   People  — everyone's score this month against last month.
//   My KPI  — the card the person being measured sees, read-only, with the
//             formula spelled out. Checklist items are ticked by Super Admin
//             only (DEV-37); everyone else sees which are done.
//
// An ordinary user has only the third, so they never see the strip.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { CAT } from "@/lib/chart-standard";
import { Link } from "react-router-dom";
import { LineChart, Line as ChartLine, XAxis, YAxis, Tooltip, ReferenceLine, ResponsiveContainer } from "recharts";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCachedJson, invalidateCachePrefix } from "@/lib/cached-fetch";
import { getCurrentUser } from "@/lib/auth";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { drillHref, SETUP_FIELD_LABEL } from "@/lib/kpi-drill";
import { todayYmdMY } from "@/lib/utils";

/** The four per-field cuts offered under the setup_completeness drill link. */
const SETUP_DRILL_FIELDS = (
  Object.keys(SETUP_FIELD_LABEL) as (keyof typeof SETUP_FIELD_LABEL)[]
).map((key) => ({ key, label: SETUP_FIELD_LABEL[key] }));

type Scoring = "AUTO" | "CHECKLIST" | "SURVEY" | "MANUAL";

type Line = {
  key: string; label: string; detail: string;
  scoring?: Scoring; formula?: string; checklistItems?: string[]; surveyQuestions?: string[];
  ratingGuide?: string[]; surveyScale?: string[];
  purpose?: string; definition?: string; measurement?: string[];
  shape: "GATE" | "RATIO"; unit: "%" | "count" | "score";
  available: boolean; blockedBy?: string; drillPath?: string; urgentDays?: number;
  target: number; weight: number;
  actual: number | null; attainment: number | null; points: number | null;
  evidence: string;
  daily?: Array<{ date: string; pct: number }>;
  scoreParts?: { late: number; early: number; urgent: number };
  breakdown?: string[];
  /** Worker cards only: the worker's own row, or their department's. */
  source?: "PERSONAL" | "DEPARTMENT";
};
type CardData = {
  period: string; locked: boolean; lines: Line[];
  /** Factory employee cards only (owner 2026-12-01). */
  subjectType?: "WORKER";
  worker?: { id: string; name: string; empNo: string; departmentCode: string; departmentName: string };
  /** Worker cards: when the month was settled (it then pays on the payslip). */
  settledAt?: string | null;
  /** Worker cards: whose bonus settings apply (own, department, none, frozen). */
  payoutSource?: "PERSONAL" | "DEPARTMENT" | "DEFAULT" | "SETTLED";
  rawScore: number | null; score: number | null;
  gateFailed: boolean; gateCap: number;
  weightMeasured: number; weightUnbuilt: number;
  payout?: {
    mode: "MONTHLY_CASH" | "SCORE_ONLY";
    amountSen: number;
    earnedSen: number;
    bands: Array<{ minScore: number; payPct: number; payAmountSen?: number | null }>;
    band: { minScore: number; payPct: number; payAmountSen?: number | null } | null;
    nextBand: { minScore: number; payPct: number; payAmountSen?: number | null } | null;
  };
};
type LibItem = {
  key: string; label: string; detail: string; shape: "GATE" | "RATIO"; unit: string;
  scoring: Scoring; formula: string; checklistItems?: string[]; surveyQuestions?: string[];
  ratingGuide?: string[]; surveyScale?: string[];
  purpose?: string; definition?: string; measurement?: string[];
  defaultTarget: number; defaultWeight: number; available: boolean;
  current: number | null; evidence: string;
  editableRules?: string[];
  penaltyPerPct?: number; earlyStepPct?: number; earlyBonusPerStep?: number; earlyMaxBonus?: number;
  urgentDays?: number; urgentBasePoints?: number; urgentStepPct?: number;
  urgentPointsPerStep?: number; urgentFullPoints?: number;
  /** Factory employees only — the figure is the worker's own. */
  workerOnly?: boolean;
  assignedTo: Holder[];
};
/** Someone carrying a KPI: an office account, a worker, or a whole department. */
type Holder = {
  userId: string; name: string; role: string; scope?: string;
  subjectType?: "WORKER" | "DEPT";
  departmentName?: string;
  reach?: { total: number; excluded: number; applies: number };
  excluded?: Array<{ userId: string; name: string }>;
};
type PersonRow = {
  userId: string; name: string; email: string; role: string;
  kpiCount: number; score: number | null; gateFailed: boolean;
  prevPeriod: string; prevScore: number | null; delta: number | null;
  subjectType?: "WORKER"; group?: string; departmentName?: string; empNo?: string;
  settled?: boolean; earnedSen?: number;
};
/** A factory employee as the KPI page lists them: id is "worker:<workers.id>". */
type WorkerOpt = {
  id: string; workerId: string; name: string; empNo: string;
  departmentCode: string; departmentName: string; group: string;
};
type DeptOpt = { id: string; code: string; name: string; activeWorkers: number };

const isWorkerId = (id: string) => id.startsWith("worker:");

/** Workers grouped under "Factory · <department>", groups and names sorted. */
function groupWorkers(ws: WorkerOpt[]): Array<[string, WorkerOpt[]]> {
  const m = new Map<string, WorkerOpt[]>();
  for (const w of ws) m.set(w.group, [...(m.get(w.group) ?? []), w]);
  return [...m.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([g, list]) => [g, [...list].sort((a, b) => a.name.localeCompare(b.name))]);
}

const fmt = (v: number | null, unit: string): string => {
  if (v === null || !Number.isFinite(v)) return "—";
  if (unit === "%") return `${v}%`;
  if (unit === "score") return v.toFixed(1);
  return String(v);
};
const scoreColour = (v: number | null) =>
  v == null ? "#9CA3AF" : v >= 90 ? "#3B6D11" : v >= 70 ? "#B5701A" : "#9A3A2D";

function monthsBack(n: number): string[] {
  const out: string[] = [];
  const d = new Date();
  for (let i = 0; i < n; i++) {
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    d.setMonth(d.getMonth() - 1);
  }
  return out;
}

const BADGE: Record<string, string> = {
  AUTO: "border-[#BFD9AE] bg-[#F2F7EE] text-[#3B6D11]",
  CHECKLIST: "border-[#AECBD9] bg-[#EEF4F7] text-[#11566D]",
  SURVEY: "border-[#C9B8D9] bg-[#F4F0F7] text-[#553D6D]",
  MANUAL: "border-[#E0C79A] bg-[#FBF5EA] text-[#7A5410]",
  GATE: "border-[#E7B8B0] bg-[#FDF3F1] text-[#9A3A2D]",
};
const SCORING_LABEL: Record<string, string> = {
  AUTO: "auto",
  CHECKLIST: "checklist",
  SURVEY: "survey",
  MANUAL: "rated by supervisor",
};
const Badge = ({ kind, children }: { kind: string; children: React.ReactNode }) => (
  <span className={`rounded border px-1.5 text-[10px] font-semibold ${BADGE[kind] ?? ""}`}>
    {children}
  </span>
);

export default function KpiPage() {
  const me = getCurrentUser();
  const { confirm } = useConfirm();
  const isSuperAdmin = (me?.role ?? "").toUpperCase() === "SUPER_ADMIN";
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const months = useMemo(() => monthsBack(12), []);

  type Tab = "library" | "people" | "mine";
  const [tab, setTab] = useState<Tab>(isSuperAdmin ? "library" : "mine");
  const [viewUserId, setViewUserId] = useState("");

  const { data: usersResp } = useCachedJson<{
    data?: Array<{ id: string; email: string; displayName?: string; role?: string }>;
  }>(isSuperAdmin ? "/api/users" : "");

  const { data: libResp, loading: libLoading } = useCachedJson<{ data?: LibItem[] }>(
    isSuperAdmin && tab === "library" ? `/api/kpi/library?period=${period}` : "",
  );
  const { data: peopleResp, loading: peopleLoading } = useCachedJson<{ data?: PersonRow[] }>(
    isSuperAdmin && tab === "people" ? `/api/kpi/people?period=${period}` : "",
  );
  // Factory employees (owner 2026-12-01). Super Admin only; the worker portal
  // has no KPI view at all.
  const { data: workersResp } = useCachedJson<{ data?: WorkerOpt[]; departments?: DeptOpt[] }>(
    isSuperAdmin ? "/api/kpi/workers" : "",
  );
  const workerOpts = useMemo(() => workersResp?.data ?? [], [workersResp]);
  const workerGroups = useMemo(() => groupWorkers(workerOpts), [workerOpts]);
  const deptOpts = workersResp?.departments ?? [];
  const { data: workerPeopleResp, loading: workerPeopleLoading } = useCachedJson<{ data?: PersonRow[] }>(
    isSuperAdmin && tab === "people" ? `/api/kpi/people/workers?period=${period}` : "",
  );

  const cardUrl =
    tab === "mine"
      ? viewUserId
        ? isWorkerId(viewUserId)
          ? `/api/kpi/workers/${encodeURIComponent(viewUserId.slice("worker:".length))}?period=${period}`
          : `/api/kpi/users/${viewUserId}?period=${period}`
        : `/api/kpi/me?period=${period}`
      : "";
  const { data: cardResp, loading: cardLoading } = useCachedJson<{ data?: CardData }>(cardUrl);
  const card = cardResp?.data;

  // Who the open card belongs to. `viewUserId` is set only when a Super Admin
  // clicked through from People; on your own card it is empty and the person is
  // you. The survey link has to be minted against THIS person, so it cannot
  // fall back to "whoever is first in the list".
  const cardUserId = viewUserId || String(me?.id ?? "");
  const cardUserName =
    (usersResp?.data ?? []).find((u) => u.id === cardUserId)?.displayName ||
    (usersResp?.data ?? []).find((u) => u.id === cardUserId)?.email?.split("@")[0] ||
    workerOpts.find((w) => w.id === cardUserId)?.name ||
    "this person";

  // ---- Library multi-select ------------------------------------------------
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Which KPI's explanation is open. One at a time keeps the list scannable. */
  const [expanded, setExpanded] = useState<string | null>(null);
  // Weight belongs to the KPI, not the person. Owner 2026-08-06: "当我选择了
  // 四五个东西，我怎么给那个我筛选的 KPI 设置一个权重呢?" — the first version
  // had one box per PERSON, which applied the same weight to every selected
  // KPI. Five KPIs sharing one number is not a weighting.
  const [kpiWeights, setKpiWeights] = useState<Record<string, number>>({});
  const [chosenPeople, setChosenPeople] = useState<Set<string>>(new Set());
  // DEV-36: which departments production_efficiency is scored on, pooled into
  // one figure. Empty = Overall; entries are "FAB_CUT" or "FAB_CUT:SOFA".
  // Everyone assigned in one go shares it.
  const [effScopes, setEffScopes] = useState<string[]>([]);
  // Department efficiency: the departments whose workers it scores, pooled.
  // Empty = the whole floor. Department codes only, no Sofa / Bedframe.
  const [deptEffScopes, setDeptEffScopes] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const { data: deptResp } = useCachedJson<{
    data?: Array<{ code: string; name: string; sequence: number; isProduction: boolean }>;
  }>(isSuperAdmin && tab === "library" ? "/api/departments" : "");
  const allDepts = useMemo(
    () => [...(deptResp?.data ?? [])].sort((a, b) => a.sequence - b.sequence),
    [deptResp],
  );
  const prodDepts = useMemo(() => allDepts.filter((d) => d.isProduction), [allDepts]);
  /** "FAB_CUT:SOFA,R_AND_D" → readable names. Only production_efficiency says "(all)". */
  const scopeLabel = (v: string, kpiKey = "production_efficiency") =>
    v
      .split(",")
      .map((entry) => {
        const [code, cat] = entry.split(":");
        const name = allDepts.find((d) => d.code === code)?.name ?? code;
        if (cat) return `${name} ${cat === "SOFA" ? "Sofa" : "Bedframe"}`;
        return kpiKey === "production_efficiency" ? `${name} (all)` : name;
      })
      .join(", ");
  const toggleScope = (v: string) =>
    setEffScopes((cur) => (cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v]));
  const toggleDeptEff = (v: string) =>
    setDeptEffScopes((cur) => (cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v]));

  const lib = libResp?.data ?? [];
  const pickedDefs = lib.filter((k) => picked.has(k.key));
  const togglePick = (key: string) => {
    const next = new Set(picked);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setPicked(next);
    setMsg(null);
  };

  const weightOf = (k: LibItem) => kpiWeights[k.key] ?? k.defaultWeight;
  const weightTotal = pickedDefs.reduce((sum, k) => sum + weightOf(k), 0);

  // Who the assignment reaches. A department is a live rule: every current
  // worker of it and anyone who joins later; a worker picked on their own as
  // well gets a personal row that overrides the department's.
  const [assignTo, setAssignTo] = useState<"office" | "factory">("office");
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const pickedWorkerOnly = pickedDefs.some((k) => k.workerOnly);
  const chosenDepts = deptOpts.filter((d) => chosenPeople.has(d.id));
  const chosenDeptCodes = new Set(chosenDepts.map((d) => d.code));
  const chosenOffice = [...chosenPeople].filter((id) => !id.startsWith("worker:") && !id.startsWith("dept:"));
  const chosenWorkers = workerOpts.filter((w) => chosenPeople.has(w.id));
  const reachWorkers = new Set([
    ...workerOpts.filter((w) => chosenDeptCodes.has(w.departmentCode)).map((w) => w.id),
    ...chosenWorkers.map((w) => w.id),
  ]);
  const reachTotal = chosenOffice.length + reachWorkers.size;
  const togglePerson = (id: string) => {
    const next = new Set(chosenPeople);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChosenPeople(next);
  };

  const saveBulk = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const people = [...chosenPeople];
      if (!people.length) throw new Error("Pick at least one person");
      // Same refusal as the server: a worker KPI has no meaning for an office account.
      const workerOnlyDef = pickedDefs.find((k) => k.workerOnly);
      if (workerOnlyDef && chosenOffice.length) {
        throw new Error(`${workerOnlyDef.label} is for factory employees only`);
      }
      for (const def of pickedDefs) {
        const r = await fetch(`/api/kpi/kpi/${def.key}/assignees`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            assignees: people.map((userId) => ({
              userId,
              target: def.defaultTarget,
              weight: weightOf(def),
              isActive: true,
              scope:
                def.key === "production_efficiency"
                  ? effScopes.join(",")
                  : def.key === "department_efficiency"
                    ? deptEffScopes.join(",")
                    : undefined,
            })),
          }),
        });
        const j = (await r.json()) as { success?: boolean; error?: string };
        if (!r.ok || !j.success) throw new Error(j.error || `Failed on ${def.label}`);
      }
      setMsg(
        chosenDepts.length || chosenWorkers.length
          ? `Assigned ${pickedDefs.length} KPI(s) to ${reachTotal} person(s) now` +
              (chosenDepts.length
                ? `, including everyone in ${chosenDepts.map((d) => d.name).join(", ")} (and anyone who joins later).`
                : ".")
          : `Assigned ${pickedDefs.length} KPI(s) to ${people.length} person(s).`,
      );
      setPicked(new Set());
      setEffScopes([]);
      setDeptEffScopes([]);
      invalidateCachePrefix("/api/kpi");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  // Taking one person off one KPI. The upsert route already accepts
  // isActive:false; the Library only reads active rows, so the chip goes.
  // Target and weight are overwritten, which is harmless: re-assigning sends
  // both again.
  const unassign = async (k: LibItem, a: LibItem["assignedTo"][number]) => {
    const ok = await confirm({
      title: "Remove from KPI?",
      message:
        a.subjectType === "DEPT"
          ? `Take ${a.name} off "${k.label}"? It stops for ${a.reach?.applies ?? 0} worker(s) and for anyone who joins later; workers set individually keep theirs. Months already settled keep their score.`
          : `Take ${a.name} off "${k.label}"? Months already settled keep their score.`,
      danger: true,
      confirmLabel: "Remove",
    });
    if (!ok) return;
    setMsg(null);
    const r = await fetch(`/api/kpi/kpi/${k.key}/assignees`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        assignees: [{ userId: a.userId, target: k.defaultTarget, weight: 0, isActive: false }],
      }),
    });
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; error?: string };
    if (!r.ok || !j.success) setMsg(j.error || `Could not remove ${a.name}`);
    invalidateCachePrefix("/api/kpi");
  };

  // ---- Payout settings, per person ----------------------------------------
  // Lives on the person's own card rather than in a separate screen: the pot
  // is decided while looking at what they actually score, and the ladder is
  // meaningless without the score beside it.
  const [payOpen, setPayOpen] = useState(false);
  const [payForm, setPayForm] = useState<{
    mode: "MONTHLY_CASH" | "SCORE_ONLY";
    amountRM: number;
    bands: Array<{ minScore: number; payPct: number; payAmountSen?: number | null }>;
    /** Whole-ladder toggle: rungs as a share of the pot, or as flat sums. */
    byAmount: boolean;
  } | null>(null);
  const [paySaving, setPaySaving] = useState(false);
  const [payMsg, setPayMsg] = useState<string | null>(null);

  // Whose bonus the form edits: the open card's person, or a whole department
  // (its workers inherit it unless they have their own, 2026-12-01).
  const [payTarget, setPayTarget] = useState<{ id: string; name: string } | null>(null);
  const openDeptPayout = async (deptCode: string, deptName: string) => {
    const id = `dept:${deptCode}`;
    const r = await fetch(`/api/kpi/payout/${id}`);
    const j = (await r.json().catch(() => ({}))) as {
      data?: { mode: "MONTHLY_CASH" | "SCORE_ONLY"; amountSen: number; bands: Array<{ minScore: number; payPct: number; payAmountSen?: number | null }> };
    };
    const cur = j.data;
    setPayTarget({ id, name: `all of ${deptName}` });
    setPayForm({
      mode: cur?.mode ?? "SCORE_ONLY",
      amountRM: cur ? cur.amountSen / 100 : 0,
      bands: cur?.bands?.length ? [...cur.bands].sort((a, b) => b.minScore - a.minScore) : [
        { minScore: 90, payPct: 100 }, { minScore: 80, payPct: 80 }, { minScore: 70, payPct: 60 }, { minScore: 60, payPct: 40 },
      ],
      byAmount: (cur?.bands ?? []).some((b) => b.payAmountSen != null),
    });
    setPayMsg(null);
    setPayOpen(true);
  };

  const openPayout = () => {
    setPayTarget(null);
    const cur = card?.payout;
    setPayForm({
      mode: cur?.mode ?? "SCORE_ONLY",
      amountRM: cur ? cur.amountSen / 100 : 0,
      bands: cur?.bands?.length
        ? [...cur.bands].sort((a, b) => b.minScore - a.minScore)
        : [
            { minScore: 90, payPct: 100 },
            { minScore: 80, payPct: 80 },
            { minScore: 70, payPct: 60 },
            { minScore: 60, payPct: 40 },
          ],
      byAmount: (cur?.bands ?? []).some((b) => b.payAmountSen != null),
    });
    setPayMsg(null);
    setPayOpen(true);
  };

  const savePayout = async () => {
    if (!payForm) return;
    setPaySaving(true);
    setPayMsg(null);
    try {
      const target = payTarget?.id || viewUserId || me?.id;
      if (!target) throw new Error("No person selected");
      const r = await fetch(`/api/kpi/payout/${target}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: payForm.mode,
          amountSen: Math.round(payForm.amountRM * 100),
          // Strip the unused half so the stored ladder says which kind it is.
          bands: payForm.bands.map((b) =>
            payForm.byAmount
              ? { minScore: b.minScore, payPct: 0, payAmountSen: Math.round(b.payAmountSen ?? 0) }
              : { minScore: b.minScore, payPct: b.payPct, payAmountSen: null },
          ),
        }),
      });
      const j = (await r.json()) as { success?: boolean; error?: string };
      if (!r.ok || !j.success) throw new Error(j.error || `Save failed (${r.status})`);
      setPayMsg("Saved.");
      setPayOpen(false);
      invalidateCachePrefix("/api/kpi");
    } catch (e) {
      setPayMsg(e instanceof Error ? e.message : "Save failed");
    } finally {
      setPaySaving(false);
    }
  };

  const tickItem = async (kpiKey: string, itemIndex: number, done: boolean) => {
    await fetch(`/api/kpi/checklist/${kpiKey}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period, itemIndex, done, userId: viewUserId || undefined }),
    });
    invalidateCachePrefix("/api/kpi");
  };

  const saveRating = async (kpiKey: string, score: number, note: string) => {
    const res = await fetch(`/api/kpi/rating/${kpiKey}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period, score, note, userId: viewUserId || undefined }),
    });
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(j.error || "Could not save the rating");
    invalidateCachePrefix("/api/kpi");
  };

  // Per-worker override from the card: switch this one worker off a KPI that
  // their department carries. The department keeps it for everyone else.
  const excludeFromDept = async (l: Line) => {
    const ok = await confirm({
      title: "Remove for this worker?",
      message: `"${l.label}" stays on the rest of the department. ${cardUserName} stops carrying it from this month. Months already settled keep their score.`,
      confirmLabel: "Remove for this worker",
    });
    if (!ok) return;
    const r = await fetch(`/api/kpi/kpi/${l.key}/assignees`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assignees: [{ userId: viewUserId, target: l.target, weight: 0, isActive: false }] }),
    });
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; error?: string };
    if (!r.ok || !j.success) setPayMsg(j.error || "Could not remove it");
    invalidateCachePrefix("/api/kpi");
  };

  // Settling a finished month freezes it and is what puts the KPI payout on
  // the worker's payslip as "KPI allowance" (owner 2026-12-01). A running
  // month cannot be settled; the server refuses it too.
  // Malaysia time: on the 1st before 08:00 the UTC month is still the old one.
  const thisMonth = todayYmdMY().slice(0, 7);
  const periodFinished = period < thisMonth;
  const [settleMsg, setSettleMsg] = useState<string | null>(null);
  const settle = async (subjectIds?: string[]) => {
    const who = subjectIds ? cardUserName : "every factory employee who carries a KPI";
    const ok = await confirm({
      title: `Settle ${period}?`,
      message: `This freezes ${period} for ${who}. Their KPI payout is then paid on the ${period} payslip as "KPI allowance" (regenerate the payslip if it is already drafted). It can be reopened only while that payslip is still a draft.`,
      confirmLabel: "Settle",
    });
    if (!ok) return;
    setSettleMsg(null);
    const r = await fetch("/api/kpi/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period, subjectIds }),
    });
    const j = (await r.json().catch(() => ({}))) as {
      success?: boolean; error?: string; settled?: Array<{ payoutSen: number }>; skipped?: number;
      zeroPay?: Array<{ name: string; reason: string }>;
      blocked?: Array<{ name: string; reason: string }>;
    };
    if (!r.ok || !j.success) setSettleMsg(j.error || "Could not settle");
    else {
      const total = (j.settled ?? []).reduce((sum, x) => sum + x.payoutSen, 0);
      setSettleMsg(
        `Settled ${(j.settled ?? []).length} worker(s), KPI allowance RM ${(total / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })} in total` +
          (j.skipped ? ` · ${j.skipped} already settled or without KPIs` : "") + "." +
          ((j.zeroPay ?? []).length
            ? ` Settled at RM 0: ${(j.zeroPay ?? []).map((x) => `${x.name} (${x.reason})`).join(", ")}.`
            : "") +
          ((j.blocked ?? []).length
            ? ` Not settled: ${(j.blocked ?? []).map((x) => `${x.name} (${x.reason})`).join(", ")}.`
            : ""),
      );
    }
    invalidateCachePrefix("/api/kpi");
  };
  const reopen = async () => {
    const ok = await confirm({
      title: `Reopen ${period}?`,
      message: `${cardUserName}'s ${period} goes back to live figures and the KPI allowance comes off. Regenerate the ${period} payslip afterwards.`,
      confirmLabel: "Reopen",
      danger: true,
    });
    if (!ok) return;
    const r = await fetch("/api/kpi/settle/reopen", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period, subjectId: viewUserId }),
    });
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; error?: string };
    setSettleMsg(!r.ok || !j.success ? j.error || "Could not reopen" : `Reopened ${period}. Regenerate the payslip.`);
    invalidateCachePrefix("/api/kpi");
  };

  const openPerson = (userId: string) => {
    setViewUserId(userId);
    setTab("mine");
  };

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-6xl">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5A5550]">Performance</p>
          <h1 className="text-2xl font-bold text-[#1F1D1B]">KPI</h1>
          <p className="text-xs text-[#9CA3AF] mt-0.5">Settled monthly · targets set by Super Admin</p>
        </div>
        <select
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
          className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs"
        >
          {months.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </div>

      {isSuperAdmin && (
        <div className="flex gap-1 flex-wrap">
          {([["library", "Library"], ["people", "People"], ["mine", viewUserId ? "Card" : "My KPI"]] as const).map(
            ([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`rounded-md border px-3.5 py-1.5 text-xs ${
                  tab === id
                    ? "bg-[#6B5C32] text-white border-[#6B5C32] font-semibold"
                    : "border-[#E2DDD8] bg-[#FAF9F7]"
                }`}
              >
                {label}
              </button>
            ),
          )}
        </div>
      )}

      {/* ---------------- Library ---------------- */}
      {isSuperAdmin && tab === "library" && (
        <div className="grid grid-cols-1 lg:grid-cols-[1.25fr_1fr] gap-3 items-start">
          <Card className="bg-white rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#E2DDD8] flex justify-between items-center gap-2 flex-wrap">
              <div>
                <p className="text-sm font-bold">All KPIs</p>
                <p className="text-[11px] text-[#9CA3AF]">
                  {lib.length} defined · click KPIs to pick them, then assign in one go
                </p>
                {/* A failed removal with nothing picked has no Assign footer to
                    show in, so the message surfaces here. */}
                {msg && !pickedDefs.length && <p className="text-[11px] text-[#9A3A2D]">{msg}</p>}
              </div>
            </div>
            {libLoading && !lib.length ? (
              <Skeleton height={200} />
            ) : (
              lib.map((k, i) => {
                const open = expanded === k.key;
                // The worker KPIs sit at the end of the catalogue; head them.
                const firstFactory = k.workerOnly && !lib[i - 1]?.workerOnly;
                return (
                  <div key={k.key}>
                  {firstFactory && (
                    <div className="px-4 py-2 bg-[#F7F4EF] border-b border-[#EFEBE4] text-[10.5px] font-semibold uppercase tracking-wide text-[#6B5C32]">
                      Factory employees · the worker&apos;s own figures
                    </div>
                  )}
                  <div
                    className={`border-b border-[#EFEBE4] last:border-0 ${
                      picked.has(k.key) ? "bg-[#FBF8F2]" : ""
                    }`}
                  >
                    {/* Compact row: tick, name, value. The definition used to
                        sit here in full and turned every row into a wall of
                        text — the list has to be scannable first, explained
                        second. */}
                    {/* The whole row picks the KPI, not just the tick; the tick
                        is readOnly so its own click bubbles here once. */}
                    <div
                      onClick={() => togglePick(k.key)}
                      className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-[#FBF8F2]"
                    >
                      <input
                        type="checkbox"
                        checked={picked.has(k.key)}
                        readOnly
                        aria-label={`Pick ${k.label}`}
                        className="shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[13px] font-semibold text-[#1F1D1B]">{k.label}</span>
                          <Badge kind={k.scoring}>{SCORING_LABEL[k.scoring] ?? "auto"}</Badge>
                        </div>
                        <div className="text-[11.5px] text-[#6B6560] mt-0.5 truncate">{k.detail}</div>
                      </div>
                      <div className="text-right shrink-0 w-28">
                        <div className="text-[15px] font-bold tabular-nums text-[#1F1D1B]">
                          {k.current === null ? "—" : fmt(k.current, k.unit)}
                        </div>
                        <div className="text-[10.5px] text-[#9CA3AF] truncate">{k.evidence || "no data"}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 px-4 pb-2.5 pl-11 flex-wrap">
                      {k.assignedTo.length === 0 ? (
                        <span className="rounded-full bg-[#F2EFE9] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
                          not assigned
                        </span>
                      ) : (
                        k.assignedTo.map((a) => (
                          <span
                            key={a.userId}
                            className={`inline-flex items-center rounded-full pl-2 text-[10px] ${
                              a.subjectType === "DEPT"
                                ? "bg-[#E6EEF2] text-[#11566D]"
                                : a.subjectType === "WORKER"
                                  ? "bg-[#EEF2E8] text-[#3B5A1F]"
                                  : "bg-[#EDE7DA] text-[#5A5550]"
                            }`}
                          >
                            {a.name}
                            {a.subjectType === "DEPT" && a.reach && (
                              <span className="ml-1 opacity-80">
                                · {a.reach.applies} worker{a.reach.applies === 1 ? "" : "s"}
                                {a.excluded?.length ? ` (excluded: ${a.excluded.map((e) => e.name).join(", ")})` : ""}
                              </span>
                            )}
                            {a.subjectType === "WORKER" && a.departmentName && (
                              <span className="ml-1 opacity-70">· {a.departmentName}</span>
                            )}
                            {a.scope && <span className="ml-1 text-[#8A8178]">· {scopeLabel(a.scope, k.key)}</span>}
                            <button
                              type="button"
                              onClick={() => unassign(k, a)}
                              aria-label={`Remove ${a.name} from ${k.label}`}
                              title="Remove"
                              className="grid h-6 w-6 place-items-center rounded-full text-[13px] leading-none text-[#8A8178] hover:bg-[#DCD3C1] hover:text-[#9A3A2D]"
                            >
                              ×
                            </button>
                          </span>
                        ))
                      )}
                      <button
                        type="button"
                        onClick={() => setExpanded(open ? null : k.key)}
                        className="ml-auto text-[11px] text-[#6B5C32] underline decoration-dotted"
                      >
                        {open ? "Hide detail" : "How it works"}
                      </button>
                    </div>

                    {open && (
                      <div className="px-4 pb-3.5 pl-11 space-y-2 bg-[#FCFBF8] border-t border-[#F2EFE9] pt-3">
                        <p className="text-[12px] text-[#1F1D1B] leading-relaxed">
                          <span className="font-semibold">Why: </span>{k.purpose}
                        </p>
                        <p className="text-[12px] text-[#3A3733] leading-relaxed">
                          <span className="font-semibold">What is counted: </span>{k.definition}
                        </p>
                        {(k.measurement?.length ?? 0) > 0 && (
                          <ol className="ml-4 list-decimal space-y-1">
                            {k.measurement!.map((m) => (
                              <li key={m} className="text-[11.5px] text-[#3A3733] leading-relaxed">{m}</li>
                            ))}
                          </ol>
                        )}
                        {k.key === "customer_delivery_date" && (k.editableRules?.length ?? 0) > 0 && (
                          <DeliveryRulesEditor item={k} />
                        )}
                        {(k.surveyQuestions?.length ?? 0) > 0 && (
                          <div>
                            <p className="text-[11.5px] font-semibold text-[#1F1D1B] mb-1">
                              The {k.surveyQuestions!.length} questions — each answered 1–5, worth 20 points
                            </p>
                            <ol className="ml-4 list-decimal space-y-0.5">
                              {k.surveyQuestions!.map((q) => (
                                <li key={q} className="text-[11.5px] text-[#3A3733] leading-relaxed">{q}</li>
                              ))}
                            </ol>
                            {(k.surveyScale?.length ?? 0) > 0 && (
                              <div className="mt-2">
                                <p className="text-[11.5px] font-semibold text-[#1F1D1B] mb-1">
                                  What each answer means
                                </p>
                                {/* Best first — the customer reads it that way. */}
                                <ul className="space-y-0.5">
                                  {k.surveyScale!.map((label, i) => ({ label, star: i + 1 }))
                                    .reverse()
                                    .map(({ label, star }) => (
                                      <li key={label} className="text-[11.5px] text-[#3A3733]">
                                        <span className="font-semibold">{star}</span> — {label}{" "}
                                        <span className="text-[#9CA3AF]">({star * 4} pts)</span>
                                      </li>
                                    ))}
                                </ul>
                              </div>
                            )}
                            {/* The link that removes the need to key replies in
                                by hand. Super Admin only — the mint endpoint is
                                gated server-side regardless. */}
                            {isSuperAdmin && (
                              <div className="mt-2">
                                <SurveyLinkMaker
                                  kpiKey={k.key}
                                  period={period}
                                  assignedTo={k.assignedTo}
                                />
                              </div>
                            )}
                          </div>
                        )}
                        {(k.checklistItems?.length ?? 0) > 0 && (
                          <div>
                            <p className="text-[11.5px] font-semibold text-[#1F1D1B] mb-1">
                              The {k.checklistItems!.length} items
                            </p>
                            <ul className="ml-4 list-disc space-y-0.5">
                              {k.checklistItems!.map((it) => (
                                <li key={it} className="text-[11.5px] text-[#3A3733]">{it}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {(k.ratingGuide?.length ?? 0) > 0 && (
                          <div>
                            <p className="text-[11.5px] font-semibold text-[#1F1D1B] mb-1">
                              What the supervisor is scoring against
                            </p>
                            <ul className="ml-4 list-disc space-y-0.5">
                              {k.ratingGuide!.map((g) => (
                                <li key={g} className="text-[11.5px] text-[#3A3733]">{g}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  </div>
                );
              })
            )}
          </Card>

          <Card className="bg-white rounded-xl overflow-hidden lg:sticky lg:top-[calc(var(--app-sticky-h,0px)+1rem)]">
            <CardContent className="p-4">
              <p className="text-sm font-bold">
                {pickedDefs.length ? `Assign ${pickedDefs.length} KPI(s)` : "Pick a KPI"}
              </p>
              <p className="text-[11px] text-[#9CA3AF]">
                {pickedDefs.length
                  ? "Targets come from the catalogue — you set the weight"
                  : "Click one or more KPIs on the left to assign them"}
              </p>
              {/* Weight per KPI — a target belongs to the KPI, so the weight
                  it carries does too. */}
              {pickedDefs.map((k) => (
                <div key={k.key} className="flex items-center gap-2 mt-2 text-[11.5px]">
                  <span className="flex-1 min-w-0">
                    <b>{k.label}</b>
                    <span className="block text-[#9CA3AF]">
                      target {fmt(k.defaultTarget, k.unit)} · now{" "}
                      {k.current === null ? "—" : fmt(k.current, k.unit)}
                    </span>
                  </span>
                  <input
                    type="number"
                    value={kpiWeights[k.key] ?? k.defaultWeight}
                    onChange={(e) => setKpiWeights({ ...kpiWeights, [k.key]: Number(e.target.value) })}
                    className="w-14 rounded border border-[#E2DDD8] px-2 py-0.5 text-right text-[11px] tabular-nums"
                  />
                  <span className="text-[10px] text-[#9CA3AF]">wt</span>
                </div>
              ))}
              {pickedDefs.some((k) => k.key === "production_efficiency") && (
                <div className="mt-3 text-[11.5px]">
                  <div className="flex items-baseline justify-between gap-2">
                    <b>Production time efficiency: departments</b>
                    {effScopes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setEffScopes([])}
                        className="shrink-0 text-[11px] text-[#6B5C32] underline decoration-dotted"
                      >
                        Back to Overall
                      </button>
                    )}
                  </div>
                  <span className="block text-[#9CA3AF]">
                    {effScopes.length
                      ? `Scored on ${scopeLabel(effScopes.join(","))} combined. Everyone picked below shares that figure.`
                      : "Nothing ticked: Overall, the whole floor. Tick one or more to score only those departments, combined."}
                  </span>
                  <div className="mt-1.5 max-h-[30vh] overflow-y-auto rounded border border-[#E2DDD8] bg-white">
                    {prodDepts.map((d) => (
                      <div key={d.code} className="flex flex-wrap items-center gap-1.5 border-b border-[#F2EFE9] px-2 py-1.5 last:border-0">
                        <span className="min-w-0 flex-1 basis-28 truncate">{d.name}</span>
                        {[
                          { v: d.code, label: "All" },
                          { v: `${d.code}:SOFA`, label: "Sofa" },
                          { v: `${d.code}:BEDFRAME`, label: "Bedframe" },
                        ].map((o) => {
                          const on = effScopes.includes(o.v);
                          return (
                            <button
                              key={o.v}
                              type="button"
                              aria-pressed={on}
                              aria-label={`${d.name} ${o.label}`}
                              onClick={() => toggleScope(o.v)}
                              className={`rounded-full border px-2.5 py-0.5 text-[11px] ${
                                on
                                  ? "border-[#6B5C32] bg-[#6B5C32] text-white"
                                  : "border-[#E2DDD8] text-[#5A5550] hover:bg-[#FBF8F2]"
                              }`}
                            >
                              {o.label}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {pickedDefs.some((k) => k.key === "department_efficiency") && (
                <div className="mt-3 text-[11.5px]">
                  <div className="flex items-baseline justify-between gap-2">
                    <b>Department efficiency: departments</b>
                    {deptEffScopes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setDeptEffScopes([])}
                        className="shrink-0 text-[11px] text-[#6B5C32] underline decoration-dotted"
                      >
                        Back to whole floor
                      </button>
                    )}
                  </div>
                  <span className="block text-[#9CA3AF]">
                    {deptEffScopes.length
                      ? `Scored on the workers of ${scopeLabel(deptEffScopes.join(","), "department_efficiency")}, combined, as Dashboard Experimental shows it.`
                      : "Nothing ticked: the whole floor. Tick one or more departments to score only their workers, combined."}
                  </span>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {allDepts.map((d) => {
                      const on = deptEffScopes.includes(d.code);
                      return (
                        <button
                          key={d.code}
                          type="button"
                          aria-pressed={on}
                          onClick={() => toggleDeptEff(d.code)}
                          className={`rounded-full border px-2.5 py-0.5 text-[11px] ${
                            on
                              ? "border-[#6B5C32] bg-[#6B5C32] text-white"
                              : "border-[#E2DDD8] text-[#5A5550] hover:bg-[#FBF8F2]"
                          }`}
                        >
                          {d.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </CardContent>
            {pickedDefs.length > 0 && (
              <div className="border-t border-[#E2DDD8] bg-[#FAF9F7] px-4 py-3">
                <div className="flex justify-between items-center mb-1.5">
                  <span className="text-[11px] font-bold">Who carries them</span>
                  <span
                    className="text-[11px] font-semibold"
                    style={{ color: Math.round(weightTotal) === 100 ? "#3B6D11" : "#B5701A" }}
                  >
                    Weights {Math.round(weightTotal * 10) / 10}
                    {Math.round(weightTotal) === 100 ? " ✓" : " / 100"}
                  </span>
                </div>
                <div className="flex gap-1 mb-2" role="tablist" aria-label="Who to assign to">
                  {([["office", "Office accounts"], ["factory", "Factory employees"]] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={assignTo === id}
                      onClick={() => setAssignTo(id)}
                      className={`rounded-md border px-2.5 py-1 text-[11px] ${
                        assignTo === id ? "bg-[#6B5C32] text-white border-[#6B5C32] font-semibold" : "border-[#E2DDD8] bg-white"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {pickedWorkerOnly && assignTo === "office" && (
                  <p className="mb-1.5 text-[11px] text-[#B5701A]">
                    Worker KPIs are measured for factory employees only. Switch to Factory employees.
                  </p>
                )}
                {/* Scrolls inside the panel so Assign stays in view. */}
                {assignTo === "factory" ? (
                  <div className="max-h-[45vh] overflow-y-auto -mx-1 px-1 text-[11.5px]">
                    <p className="font-semibold text-[#1F1D1B]">Whole department</p>
                    <p className="text-[10.5px] text-[#9CA3AF] mb-1">
                      Every active worker in it now, and anyone who joins later. Pick a worker below as well to give them their own target or weight.
                    </p>
                    {deptOpts.length === 0 && <p className="text-[#9CA3AF] py-1">No active factory employees.</p>}
                    {deptOpts.map((d) => (
                      <label key={d.id} className="flex items-center gap-2 py-1 cursor-pointer">
                        <input type="checkbox" checked={chosenPeople.has(d.id)} onChange={() => togglePerson(d.id)} />
                        <span className="flex-1 truncate">
                          All of {d.name}{" "}
                          <span className="text-[#9CA3AF]">· {d.activeWorkers} active worker{d.activeWorkers === 1 ? "" : "s"}</span>
                        </span>
                        {pickedDefs.every((k) => k.assignedTo.some((a) => a.userId === d.id)) && (
                          <span className="shrink-0 rounded-full bg-[#F2F7EE] px-1.5 text-[10px] text-[#3B6D11]">has it</span>
                        )}
                      </label>
                    ))}
                    <p className="font-semibold text-[#1F1D1B] mt-2.5">Individual employees</p>
                    {workerGroups.map(([group, ws]) => {
                      const isOpen = openGroups.has(group);
                      const picked = ws.filter((w) => chosenPeople.has(w.id)).length;
                      return (
                        <div key={group} className="border-b border-[#F2EFE9] last:border-0">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => {
                              const next = new Set(openGroups);
                              if (next.has(group)) next.delete(group);
                              else next.add(group);
                              setOpenGroups(next);
                            }}
                            className="flex w-full items-center justify-between py-1.5 text-left text-[11px] text-[#5A5550]"
                          >
                            <span>{isOpen ? "▾" : "▸"} {group} <span className="text-[#9CA3AF]">({ws.length})</span></span>
                            {picked > 0 && <span className="text-[10px] text-[#6B5C32]">{picked} picked</span>}
                          </button>
                          {isOpen && ws.map((w) => (
                            <label key={w.id} className="flex items-center gap-2 py-1 pl-4 cursor-pointer">
                              <input type="checkbox" checked={chosenPeople.has(w.id)} onChange={() => togglePerson(w.id)} />
                              <span className="flex-1 truncate">
                                {w.name} {w.empNo && <span className="text-[#9CA3AF]">· {w.empNo}</span>}
                              </span>
                              {pickedDefs.every((k) => k.assignedTo.some((a) => a.userId === w.id)) && (
                                <span className="shrink-0 rounded-full bg-[#F2F7EE] px-1.5 text-[10px] text-[#3B6D11]">has it</span>
                              )}
                            </label>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                <div className="max-h-[45vh] overflow-y-auto -mx-1 px-1">
                  {(usersResp?.data ?? []).map((u) => (
                    <label key={u.id} className="flex items-center gap-2 py-1 text-[11.5px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={chosenPeople.has(u.id)}
                        onChange={() => {
                          const next = new Set(chosenPeople);
                          if (next.has(u.id)) next.delete(u.id);
                          else next.add(u.id);
                          setChosenPeople(next);
                        }}
                      />
                      <span className="flex-1 truncate">
                        {u.displayName || u.email} <span className="text-[#9CA3AF]">· {u.role}</span>
                      </span>
                      {pickedDefs.every((k) => k.assignedTo.some((a) => a.userId === u.id)) && (
                        <span className="shrink-0 rounded-full bg-[#F2F7EE] px-1.5 text-[10px] text-[#3B6D11]">has it</span>
                      )}
                    </label>
                  ))}
                </div>
                )}
                {(chosenDepts.length > 0 || chosenWorkers.length > 0) && (
                  <p className="mt-2 rounded border border-[#E2DDD8] bg-white px-2 py-1.5 text-[11px] text-[#1F1D1B]">
                    Applies to <b>{reachTotal}</b> {reachTotal === 1 ? "person" : "people"} now
                    {chosenOffice.length > 0 && <> ({chosenOffice.length} office)</>}
                    {chosenDepts.length > 0 && (
                      <>, including all of {chosenDepts.map((d) => `${d.name} (${d.activeWorkers})`).join(", ")} and anyone who joins later</>
                    )}
                    .
                  </p>
                )}
                <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={saveBulk}
                    disabled={saving}
                    className="rounded-md bg-[#6B5C32] px-3 py-1.5 text-[11.5px] font-semibold text-white disabled:opacity-50"
                  >
                    {saving ? "Assigning…" : "Assign"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPicked(new Set()); setMsg(null); }}
                    className="rounded-md border border-[#E2DDD8] px-3 py-1.5 text-[11.5px]"
                  >
                    Clear
                  </button>
                  {msg && <span className="text-[11px] text-[#5A5550]">{msg}</span>}
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* ---------------- People ---------------- */}
      {isSuperAdmin && tab === "people" && (
        <Card className="bg-white rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E2DDD8]">
            <p className="text-sm font-bold">People</p>
            <p className="text-[11px] text-[#9CA3AF]">click a row to open their card</p>
          </div>
          {peopleLoading && !peopleResp ? (
            <Skeleton height={180} />
          ) : (
            <table className="w-full text-[12.5px]">
              <thead>
                <tr className="border-b border-[#E2DDD8] text-[10px] uppercase tracking-wide text-[#9CA3AF]">
                  <th className="text-left px-4 py-2 font-semibold">Person</th>
                  <th className="text-right px-3 py-2 font-semibold">KPIs</th>
                  <th className="text-left px-3 py-2 font-semibold">Attainment</th>
                  <th className="text-right px-3 py-2 font-semibold">Last month</th>
                  <th className="text-right px-4 py-2 font-semibold">Score</th>
                </tr>
              </thead>
              <tbody>
                {(peopleResp?.data ?? []).map((p) => (
                  <tr
                    key={p.userId}
                    onClick={() => openPerson(p.userId)}
                    className="border-b border-[#F0ECE6] last:border-0 cursor-pointer hover:bg-[#FBF8F2]"
                  >
                    <td className="px-4 py-2.5">
                      <b>{p.name}</b> <span className="text-[#9CA3AF]">· {p.role}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right text-[#9CA3AF] tabular-nums">{p.kpiCount}</td>
                    <td className="px-3 py-2.5">
                      <div className="h-1.5 rounded bg-[#F0ECE6] overflow-hidden">
                        <div
                          className="h-full rounded"
                          style={{
                            width: `${Math.max(0, Math.min(100, p.score ?? 0))}%`,
                            background: scoreColour(p.score),
                          }}
                        />
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-[#9CA3AF]">
                      {p.prevScore == null ? "—" : p.prevScore}
                      {p.delta != null && (
                        <span style={{ color: p.delta >= 0 ? "#3B6D11" : "#9A3A2D" }}>
                          {" "}{p.delta >= 0 ? "↑" : "↓"}{Math.abs(p.delta)}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right font-bold tabular-nums" style={{ color: scoreColour(p.score) }}>
                      {p.score ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}

      {/* ---------------- People: factory employees ---------------- */}
      {isSuperAdmin && tab === "people" && (
        <Card className="bg-white rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E2DDD8]">
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div>
                <p className="text-sm font-bold">Factory employees</p>
                <p className="text-[11px] text-[#9CA3AF]">active workers by department · click a row to open their card</p>
              </div>
              {periodFinished ? (
                <button
                  type="button"
                  onClick={() => settle()}
                  className="rounded-md bg-[#6B5C32] px-3 py-1.5 text-[11.5px] font-semibold text-white"
                >
                  Settle {period}
                </button>
              ) : (
                <span className="text-[11px] text-[#9CA3AF]">{period} is still running: it can be settled once the month is over</span>
              )}
            </div>
            {settleMsg && <p className="mt-1 text-[11px] text-[#5A5550]">{settleMsg}</p>}
          </div>
          {payOpen && payForm && payTarget && (
            <div className="border-b border-[#E2DDD8] bg-[#FCFBF8] px-4 py-3 space-y-2 text-[12px]">
              <p className="text-sm font-bold">Bonus for {payTarget.name}</p>
              <p className="text-[11px] text-[#5A5550]">
                Every worker in the department uses this unless they have their own bonus set. Paid as KPI allowance on the payslip once the month is settled.
              </p>
              <div className="flex gap-3 flex-wrap items-end">
                <label>
                  <span className="block text-[11px] text-[#5A5550] mb-1">How it pays</span>
                  <select
                    value={payForm.mode}
                    onChange={(e) => setPayForm({ ...payForm, mode: e.target.value as "MONTHLY_CASH" | "SCORE_ONLY" })}
                    className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs"
                  >
                    <option value="SCORE_ONLY">Score only — no monthly bonus</option>
                    <option value="MONTHLY_CASH">Monthly cash</option>
                  </select>
                </label>
                {payForm.mode === "MONTHLY_CASH" && (
                  <label>
                    <span className="block text-[11px] text-[#5A5550] mb-1">Bonus at the top band (RM)</span>
                    <input
                      type="number"
                      value={payForm.amountRM}
                      onChange={(e) => setPayForm({ ...payForm, amountRM: Number(e.target.value) })}
                      className="h-8 w-32 rounded-md border border-[#E2DDD8] px-2 text-right text-xs tabular-nums"
                    />
                  </label>
                )}
                <button type="button" onClick={savePayout} disabled={paySaving} className="h-8 rounded-md bg-[#6B5C32] px-3 text-[11.5px] font-semibold text-white disabled:opacity-50">
                  {paySaving ? "Saving…" : "Save"}
                </button>
                <button type="button" onClick={() => { setPayOpen(false); setPayTarget(null); }} className="h-8 rounded-md border border-[#E2DDD8] px-3 text-[11.5px]">
                  Cancel
                </button>
              </div>
              {payForm.mode === "MONTHLY_CASH" && (
                <p className="text-[11px] text-[#9CA3AF]">
                  Bands: {[...payForm.bands].sort((a, b) => b.minScore - a.minScore).map((b) => `${b.minScore}+ → ${b.payAmountSen != null ? `RM ${(b.payAmountSen / 100).toLocaleString("en-MY")}` : `${b.payPct}%`}`).join(" · ")}
                </p>
              )}
              {payMsg && <p className="text-[11px] text-[#5A5550]">{payMsg}</p>}
            </div>
          )}
          {workerPeopleLoading && !workerPeopleResp ? (
            <Skeleton height={180} />
          ) : (workerPeopleResp?.data ?? []).length === 0 ? (
            <p className="px-4 py-3 text-[12px] text-[#9CA3AF]">No active factory employees.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr className="border-b border-[#E2DDD8] text-[10px] uppercase tracking-wide text-[#9CA3AF]">
                    <th className="text-left px-4 py-2 font-semibold">Employee</th>
                    <th className="text-right px-3 py-2 font-semibold">KPIs</th>
                    <th className="text-right px-3 py-2 font-semibold">Last month</th>
                    <th className="text-right px-4 py-2 font-semibold">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {(workerPeopleResp?.data ?? []).map((p, i, all) => (
                    <FactoryPersonRow
                      key={p.userId}
                      p={p}
                      header={p.group !== all[i - 1]?.group ? p.group ?? "" : ""}
                      onOpen={() => openPerson(p.userId)}
                      onDeptBonus={() => openDeptPayout(String((p as PersonRow & { departmentCode?: string }).departmentCode ?? ""), p.departmentName ?? "")}
                      periodFinished={periodFinished}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* ---------------- One card ---------------- */}
      {tab === "mine" && (
        <>
          {isSuperAdmin && (
            <select
              value={viewUserId}
              onChange={(e) => setViewUserId(e.target.value)}
              className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs"
            >
              <option value="">My own card</option>
              <optgroup label="Office accounts">
                {(usersResp?.data ?? []).map((u) => (
                  <option key={u.id} value={u.id}>{u.displayName || u.email} · {u.role}</option>
                ))}
              </optgroup>
              {workerGroups.map(([group, ws]) => (
                <optgroup key={group} label={group}>
                  {ws.map((w) => (
                    <option key={w.id} value={w.id}>{w.name}{w.empNo ? ` · ${w.empNo}` : ""}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}

          {isSuperAdmin && (
            <button
              type="button"
              onClick={openPayout}
              className="ml-2 h-8 rounded-md border border-[#E2DDD8] bg-white px-3 text-xs font-semibold"
            >
              Set bonus &amp; bands
            </button>
          )}

          {isSuperAdmin && payOpen && payForm && !payTarget && (
            <Card className="bg-white rounded-xl">
              <CardContent className="p-4 space-y-3">
                <div>
                  <p className="text-sm font-bold">
                    Bonus for {payTarget?.name ?? cardUserName}
                  </p>
                  <p className="text-[11px] text-[#5A5550]">
                    {payTarget
                      ? "Every worker in the department uses this unless they have their own bonus set. Paid as KPI allowance on the payslip once the month is settled."
                      : "The score is weighted across their KPIs; the ladder turns that one score into money."}
                  </p>
                </div>

                <div className="flex gap-4 flex-wrap items-end">
                  <label className="text-[12px]">
                    <span className="block text-[11px] text-[#5A5550] mb-1">How it pays</span>
                    <select
                      value={payForm.mode}
                      onChange={(e) => setPayForm({ ...payForm, mode: e.target.value as "MONTHLY_CASH" | "SCORE_ONLY" })}
                      className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs"
                    >
                      <option value="SCORE_ONLY">Score only — settled at year end</option>
                      <option value="MONTHLY_CASH">Monthly cash</option>
                    </select>
                  </label>
                  {payForm.mode === "MONTHLY_CASH" && !payForm.byAmount && (
                    <label className="text-[12px]">
                      <span className="block text-[11px] text-[#5A5550] mb-1">Pot at the top band (RM)</span>
                      <input
                        type="number"
                        value={payForm.amountRM}
                        onChange={(e) => setPayForm({ ...payForm, amountRM: Number(e.target.value) })}
                        className="h-8 w-32 rounded-md border border-[#E2DDD8] px-2 text-right text-xs tabular-nums"
                      />
                    </label>
                  )}
                </div>

                {payForm.mode === "MONTHLY_CASH" && (
                  <div>
                    <div className="flex items-center gap-3 mb-1 flex-wrap">
                      <p className="text-[11px] font-semibold text-[#1F1D1B]">Ladder</p>
                      <label className="text-[11px] flex items-center gap-1.5">
                        <input
                          type="radio"
                          checked={!payForm.byAmount}
                          onChange={() => setPayForm({ ...payForm, byAmount: false })}
                        />
                        by % of the pot
                      </label>
                      <label className="text-[11px] flex items-center gap-1.5">
                        <input
                          type="radio"
                          checked={payForm.byAmount}
                          onChange={() => setPayForm({ ...payForm, byAmount: true })}
                        />
                        by fixed amount
                      </label>
                    </div>
                    <p className="text-[11px] text-[#5A5550] mb-2">
                      Below the lowest rung nothing is paid. The jump between rungs is what makes
                      the last few points worth chasing.
                    </p>
                    {payForm.bands.map((b, i) => (
                      <div key={i} className="flex items-center gap-2 py-1 text-[12px]">
                        <input
                          type="number"
                          value={b.minScore}
                          onChange={(e) => {
                            const bands = [...payForm.bands];
                            bands[i] = { ...b, minScore: Number(e.target.value) };
                            setPayForm({ ...payForm, bands });
                          }}
                          className="w-16 rounded border border-[#E2DDD8] px-2 py-0.5 text-right tabular-nums"
                        />
                        <span className="text-[#5A5550]">points and above pays</span>
                        {payForm.byAmount ? (
                          <>
                            <span className="text-[#5A5550]">RM</span>
                            <input
                              type="number"
                              value={(b.payAmountSen ?? 0) / 100}
                              onChange={(e) => {
                                const bands = [...payForm.bands];
                                bands[i] = { ...b, payAmountSen: Math.round(Number(e.target.value) * 100) };
                                setPayForm({ ...payForm, bands });
                              }}
                              className="w-24 rounded border border-[#E2DDD8] px-2 py-0.5 text-right tabular-nums"
                            />
                          </>
                        ) : (
                          <>
                            <input
                              type="number"
                              value={b.payPct}
                              onChange={(e) => {
                                const bands = [...payForm.bands];
                                bands[i] = { ...b, payPct: Number(e.target.value) };
                                setPayForm({ ...payForm, bands });
                              }}
                              className="w-16 rounded border border-[#E2DDD8] px-2 py-0.5 text-right tabular-nums"
                            />
                            <span className="text-[#5A5550]">%</span>
                            <span className="text-[#9CA3AF] tabular-nums">
                              = RM {((payForm.amountRM * b.payPct) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })}
                            </span>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => setPayForm({ ...payForm, bands: payForm.bands.filter((_, j) => j !== i) })}
                          className="text-[#9A3A2D] text-[11px]"
                        >
                          remove
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setPayForm({
                          ...payForm,
                          bands: [...payForm.bands, { minScore: 50, payPct: 20, payAmountSen: 0 }],
                        })
                      }
                      className="mt-1 text-[11px] underline decoration-dotted text-[#6B5C32]"
                    >
                      + add a rung
                    </button>
                  </div>
                )}

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={savePayout}
                    disabled={paySaving}
                    className="rounded-md bg-[#6B5C32] px-3 py-1.5 text-[11.5px] font-semibold text-white disabled:opacity-50"
                  >
                    {paySaving ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPayOpen(false)}
                    className="rounded-md border border-[#E2DDD8] px-3 py-1.5 text-[11.5px]"
                  >
                    Cancel
                  </button>
                  {payMsg && <span className="text-[11px] text-[#5A5550]">{payMsg}</span>}
                </div>
              </CardContent>
            </Card>
          )}

          {cardLoading && !card ? (
            <Skeleton height={200} />
          ) : !card || card.lines.length === 0 ? (
            <Card className="bg-white rounded-xl">
              <CardContent className="p-6 text-sm text-[#5A5550]">
                No KPIs are assigned{viewUserId ? " to this person" : " to you"} yet.
                {isSuperAdmin && <> Use the <b>Library</b> tab to assign some.</>}
              </CardContent>
            </Card>
          ) : (
            <>
              {card.worker && (
                <div className="flex items-center gap-2 flex-wrap text-[12px] text-[#5A5550]">
                  <span>
                    <b className="text-[#1F1D1B]">{card.worker.name}</b>
                    {card.worker.empNo && <> · {card.worker.empNo}</>} · Factory · {card.worker.departmentName || "No department"}
                  </span>
                  {card.locked ? (
                    <>
                      <span className="rounded border border-[#BFD9AE] bg-[#F2F7EE] px-1.5 py-0.5 text-[10.5px] font-semibold text-[#3B6D11]">
                        Settled · pays RM {((card.payout?.earnedSen ?? 0) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })} as KPI allowance on the {card.period} payslip
                      </span>
                      {isSuperAdmin && (
                        <button type="button" onClick={reopen} className="text-[11px] text-[#9A3A2D] underline decoration-dotted">
                          Reopen
                        </button>
                      )}
                    </>
                  ) : periodFinished ? (
                    isSuperAdmin && (
                      <button
                        type="button"
                        onClick={() => settle([viewUserId])}
                        className="rounded-md border border-[#6B5C32] px-2.5 py-1 text-[11px] font-semibold text-[#6B5C32]"
                      >
                        Settle {card.period}: pay on the payslip
                      </button>
                    )
                  ) : (
                    <span className="text-[11px] text-[#9CA3AF]">Live month: nothing is paid until it is settled</span>
                  )}
                  {settleMsg && <span className="text-[11px] text-[#5A5550]">{settleMsg}</span>}
                </div>
              )}
              <Card className="bg-white rounded-xl">
                <CardContent className="p-5 flex items-center gap-6 flex-wrap">
                  <div>
                    <p className="text-xs text-[#9CA3AF] mb-1">
                      Score · {card.period}
                      {card.locked && (
                        <span className="ml-2 rounded border border-[#E2DDD8] bg-[#F7F4EF] px-1.5 py-0.5 text-[10px]">settled</span>
                      )}
                    </p>
                    <p className="text-4xl font-extrabold tabular-nums leading-none" style={{ color: scoreColour(card.score) }}>
                      {card.score ?? "—"}<span className="text-lg text-[#9CA3AF] font-semibold"> / 100</span>
                    </p>
                  </div>
                  {card.payout?.mode === "MONTHLY_CASH" && (
                    <div className="border-l border-[#E2DDD8] pl-6">
                      <p className="text-xs text-[#9CA3AF] mb-1">Earns this month</p>
                      <p className="text-3xl font-extrabold tabular-nums leading-none text-[#1F1D1B]">
                        RM {(card.payout.earnedSen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })}
                      </p>
                      {/* Say which rung, and what the next one is worth. 75
                          paying 60% is otherwise unexplained, and "why didn't
                          I get 75%" is the first question. */}
                      {/* A rung pays a share of the pot OR a flat sum, so the
                          wording follows whichever this ladder uses. */}
                      <p className="text-[11px] text-[#5A5550] mt-1">
                        {card.payout.band
                          ? card.payout.band.payAmountSen != null
                            ? `${card.payout.band.minScore}+ band`
                            : `${card.payout.band.payPct}% band (${card.payout.band.minScore}+) of RM ${(card.payout.amountSen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })}`
                          : "Below the lowest band — nothing is paid"}
                      </p>
                      {card.payout.nextBand && !card.locked && (
                        <p className="text-[11px] text-[#B5701A] mt-0.5">
                          {card.payout.nextBand.minScore} points pays RM{" "}
                          {(
                            (card.payout.nextBand.payAmountSen != null
                              ? card.payout.nextBand.payAmountSen
                              : (card.payout.amountSen * card.payout.nextBand.payPct) / 100) / 100
                          ).toLocaleString("en-MY", { minimumFractionDigits: 2 })}
                        </p>
                      )}
                      <div className="mt-2 flex gap-1 flex-wrap">
                        {[...card.payout.bands].sort((a, b) => b.minScore - a.minScore).map((b) => (
                          <span
                            key={b.minScore}
                            className="rounded border px-1.5 py-0.5 text-[10px] tabular-nums"
                            style={
                              card.payout?.band?.minScore === b.minScore
                                ? { borderColor: "#6B5C32", background: "#F5EFE2", fontWeight: 700 }
                                : { borderColor: "#E2DDD8", color: "#9CA3AF" }
                            }
                          >
                            {b.minScore}+ → {b.payAmountSen != null
                              ? `RM ${(b.payAmountSen / 100).toLocaleString("en-MY")}`
                              : `${b.payPct}%`}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {card.payout?.mode === "SCORE_ONLY" && (
                    <div className="border-l border-[#E2DDD8] pl-6">
                      <p className="text-xs text-[#9CA3AF] mb-1">Payout</p>
                      <p className="text-sm font-semibold text-[#5A5550]">Score only</p>
                      <p className="text-[11px] text-[#9CA3AF] mt-0.5">Settled at year end</p>
                    </div>
                  )}
                  <div className="flex-1 min-w-[220px] text-xs leading-relaxed">
                    <p className="text-[#5A5550]">Weighted across {card.weightMeasured} points.</p>
                    {card.worker && card.weightMeasured > 0 && Math.round(card.weightMeasured) !== 100 && (
                      <p className="mt-1 inline-block rounded border border-[#E0C79A] bg-[#FBF5EA] px-1.5 py-0.5 text-[11px] font-semibold text-[#7A5410]">
                        Weights add up to {Math.round(card.weightMeasured * 10) / 10}, not 100: the score is scaled to 100
                      </p>
                    )}
                    {card.worker && card.payoutSource && card.payoutSource !== "SETTLED" && (
                      <p className="mt-1 text-[11px] text-[#9CA3AF]">
                        {card.payoutSource === "DEPARTMENT"
                          ? `Bonus settings: the ${card.worker.departmentName} department's`
                          : card.payoutSource === "PERSONAL"
                            ? "Bonus settings: this worker's own"
                            : "No bonus set for this worker or their department: score only"}
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>

              {card.lines.map((l) => (
                <Card key={l.key} className="bg-white rounded-xl">
                  <CardContent className="p-4">
                    <div className="flex justify-between gap-3 flex-wrap">
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] font-bold flex items-center gap-1.5 flex-wrap">
                          {l.label}
                          {l.scoring && (
                            <Badge kind={l.scoring}>
                              {SCORING_LABEL[l.scoring] ?? "auto"}
                            </Badge>
                          )}
                          {l.source === "DEPARTMENT" && (
                            <span className="rounded border border-[#AECBD9] bg-[#EEF4F7] px-1.5 text-[10px] font-semibold text-[#11566D]">
                              from {card.worker?.departmentName || "department"}
                            </span>
                          )}
                          {isSuperAdmin && l.source === "DEPARTMENT" && !card.locked && (
                            <button
                              type="button"
                              onClick={() => excludeFromDept(l)}
                              className="text-[10.5px] font-normal text-[#9A3A2D] underline decoration-dotted"
                            >
                              Remove for this worker
                            </button>
                          )}
                        </div>
                        {l.key === "customer_delivery_date" ? (
                          <DeliveryOrderList period={period} evidence={l.evidence} urgentDays={l.urgentDays} />
                        ) : (
                          <p className="text-[12px] text-[#5A5550] mt-1.5 font-medium">{l.evidence}</p>
                        )}
                        {/* department_efficiency: the holder usually cannot open
                            Dashboard Experimental, so the card draws its daily
                            line below instead of linking to it. */}
                        {l.drillPath && l.key !== "customer_delivery_date" && l.key !== "department_efficiency" && (
                          // The card's month travels with the link. Without it
                          // the target page opens "all of them, ever", which is
                          // a different set from the one this row counted —
                          // and the disagreement makes both numbers useless.
                          <Link
                            to={drillHref(l.drillPath, period)}
                            className="text-[11px] underline decoration-dotted text-[#6B5C32]"
                          >
                            See the list →
                          </Link>
                        )}
                        {l.key === "setup_completeness" && l.drillPath && (
                          // The card reports the gap PER FIELD ("247 no BOM"),
                          // so the drill-down offers the same four cuts. "31%
                          // complete" cannot be acted on; "the 247 with no
                          // routing" is a morning's work with a visible end.
                          <span className="ml-2 text-[11px] text-[#9CA3AF]">
                            just:{" "}
                            {SETUP_DRILL_FIELDS.map((f, i) => (
                              <span key={f.key}>
                                {i > 0 && " · "}
                                <Link
                                  to={`${l.drillPath}&missing=${f.key}`}
                                  className="underline decoration-dotted text-[#6B5C32]"
                                >
                                  {f.label}
                                </Link>
                              </span>
                            ))}
                          </span>
                        )}
                      </div>
                      <div className="text-right whitespace-nowrap">
                        {card.worker ? (
                          // Worker cards: what was measured is the big number, and the
                          // score it earned is spelled out under it (owner review
                          // 2026-12-01: "36%" above "result 78%" read as two results).
                          <>
                            <p className="text-lg font-bold tabular-nums">
                              {l.actual === null ? "—" : l.unit === "count" ? `${l.actual} ${l.actual === 1 ? "incident" : "incidents"}` : fmt(l.actual, l.unit)}
                            </p>
                            <p className="text-[10.5px] text-[#9CA3AF]">
                              target {fmt(l.target, l.unit)}
                              {l.shape !== "GATE" && <> · weight {l.weight}</>}
                            </p>
                            {l.attainment !== null && (
                              <p className="text-[11px] font-semibold">
                                scores {l.attainment} of 100{l.points !== null && <> → {l.points} pts</>}
                              </p>
                            )}
                          </>
                        ) : (
                          <>
                            <p className="text-lg font-bold tabular-nums">{fmt(l.attainment, "%")}</p>
                            <p className="text-[10.5px] text-[#9CA3AF]">
                              result {fmt(l.actual, l.unit)} · target {fmt(l.target, l.unit)}
                              {l.shape !== "GATE" && <> · wt {l.weight}</>}
                            </p>
                            {l.points !== null && (
                              <p className="text-[11px] font-semibold">{l.points} pts</p>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => setExpanded(expanded === l.key ? null : l.key)}
                          aria-expanded={expanded === l.key}
                          className="mt-1 text-[11px] text-[#6B5C32] underline decoration-dotted"
                        >
                          {expanded === l.key ? "Hide calculation" : "View calculation"}
                        </button>
                      </div>
                    </div>

                    {(l.daily?.length ?? 0) > 0 && (
                      <div className="mt-3 h-40 w-full select-none [&_*]:outline-none">
                        <ResponsiveContainer width="100%" height="100%">
                          <LineChart data={l.daily} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
                            <XAxis dataKey="date" tickFormatter={(d: string) => d.slice(8)} tick={{ fontSize: 10, fill: "#9CA3AF" }} axisLine={{ stroke: "#E2DDD8" }} tickLine={false} />
                            <YAxis tick={{ fontSize: 10, fill: "#9CA3AF" }} axisLine={false} tickLine={false} width={38} unit="%" domain={[0, "auto"]} />
                            <Tooltip formatter={(v) => [`${v}%`, "Efficiency"]} contentStyle={{ fontSize: 11 }} />
                            <ReferenceLine y={l.target} stroke="#9CA3AF" strokeDasharray="4 3" label={{ value: `${l.target}% target`, fontSize: 10, fill: "#9CA3AF", position: "insideTopRight" }} />
                            <ChartLine type="monotone" dataKey="pct" stroke={CAT[0]} strokeWidth={1.75} dot={{ r: 2.5 }} isAnimationActive={false} />
                          </LineChart>
                        </ResponsiveContainer>
                      </div>
                    )}

                    {/* DEV-39: the person being measured asked to see how each
                        result is worked out. The rules come from the catalogue;
                        the last part repeats the server's own numbers for this
                        person, so nothing here is recomputed in the browser. */}
                    {expanded === l.key && (
                      <div className="mt-3 space-y-2 rounded-lg border border-[#F2EFE9] bg-[#FCFBF8] p-3">
                        {l.purpose && (
                          <p className="text-[12px] text-[#1F1D1B] leading-relaxed">
                            <span className="font-semibold">Why: </span>{l.purpose}
                          </p>
                        )}
                        {l.definition && (
                          <p className="text-[12px] text-[#3A3733] leading-relaxed">
                            <span className="font-semibold">What is counted: </span>{l.definition}
                          </p>
                        )}
                        {l.formula && (
                          <p className="text-[12px] text-[#3A3733] leading-relaxed">
                            <span className="font-semibold">Formula: </span>{l.formula}
                          </p>
                        )}
                        {(l.measurement?.length ?? 0) > 0 && (
                          <ol className="ml-4 list-decimal space-y-0.5">
                            {l.measurement!.map((m) => (
                              <li key={m} className="text-[11.5px] text-[#3A3733] leading-relaxed">{m}</li>
                            ))}
                          </ol>
                        )}
                        <div className="border-t border-[#EFEBE4] pt-2 text-[12px] text-[#3A3733] leading-relaxed">
                          <p className="font-semibold text-[#1F1D1B]">Your result for {card.period}</p>
                          {l.attainment === null ? (
                            <p>{l.evidence || "No result yet this month."}</p>
                          ) : (
                            <ol className="ml-4 list-decimal space-y-0.5">
                              {l.breakdown ? (
                                l.breakdown.map((b) => <li key={b}>{b}</li>)
                              ) : (
                                <li>Measured: <b>{fmt(l.actual, l.unit)}</b>{l.evidence && <> · {l.evidence}</>}</li>
                              )}
                              <li>
                                Score for this KPI:{" "}
                                {l.scoreParts && (
                                  <>late {l.scoreParts.late} + early bonus {l.scoreParts.early} + urgent {l.scoreParts.urgent}{l.scoreParts.late + l.scoreParts.early + l.scoreParts.urgent > 100 && " (capped)"}{l.scoreParts.late + l.scoreParts.early + l.scoreParts.urgent < 0 && " (never below 0)"} ={" "}</>
                                )}
                                <b>{l.attainment}</b> out of 100
                              </li>
                              {l.shape !== "GATE" && l.points !== null && (
                                <>
                                  <li>{l.attainment} × weight {l.weight} ÷ 100 = <b>{l.points} points</b></li>
                                  <li>
                                    Your month's score is all points earned ÷ total weight {card.weightMeasured} × 100
                                    = <b>{card.score ?? "—"}</b>
                                  </li>
                                </>
                              )}
                            </ol>
                          )}
                        </div>
                      </div>
                    )}

                    {l.scoring === "CHECKLIST" && (l.checklistItems?.length ?? 0) > 0 && (
                      <ChecklistBlock
                        kpiKey={l.key}
                        items={l.checklistItems!}
                        period={period}
                        userId={viewUserId}
                        locked={card.locked}
                        canTick={isSuperAdmin}
                        onTick={tickItem}
                      />
                    )}

                    {l.scoring === "MANUAL" && (
                      <RatingBlock
                        line={l}
                        canRate={isSuperAdmin && !card.locked}
                        onSave={saveRating}
                        // Workers have no KPI view, so the reason is a record,
                        // not something the worker reads.
                        notePlaceholder={card.worker ? "Reason, kept on record" : undefined}
                      />
                    )}

                    {/* Owner 2026-08-07: "Customer Satisfaction Survey 这一边，
                        我不能点开 Generate Code 吗？" It was only in the Library
                        tab, which is the wrong place to notice you need it —
                        you notice while looking at ONE person's card and seeing
                        "No replies received yet". The person is already chosen
                        here, so there is nothing to pick. */}
                    {l.scoring === "SURVEY" && isSuperAdmin && !card.locked && (
                      <SurveyLinkMaker
                        kpiKey={l.key}
                        period={period}
                        assignedTo={[{ userId: cardUserId, name: cardUserName }]}
                      />
                    )}
                  </CardContent>
                </Card>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The link the office actually sends a customer.
 *
 * Owner 2026-08-07: "这些是发顾客一个类似 google form submit 选择的，直接评分."
 * Pick who is being measured and who is being asked, generate, copy, send. The
 * customer opens it on their phone, rates five questions and is done — no
 * login, no ERP.
 *
 * One link, one reply, and it expires — so a link belongs to ONE customer for
 * ONE month. Generate a fresh one per customer rather than forwarding the same
 * URL around, or the first person to open it spends everyone's.
 */
/** One People row for a factory employee, with its department heading. */
function FactoryPersonRow({ p, header, onOpen, onDeptBonus, periodFinished }: {
  p: PersonRow; header: string; onOpen: () => void; onDeptBonus: () => void; periodFinished: boolean;
}) {
  return (
    <>
      {header && (
        <tr className="bg-[#F7F4EF]">
          <td colSpan={4} className="px-4 py-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[#6B5C32]">
            <span>{header}</span>
            {p.departmentName && (
              <button
                type="button"
                onClick={onDeptBonus}
                className="ml-3 normal-case tracking-normal font-normal text-[11px] underline decoration-dotted"
              >
                Department bonus
              </button>
            )}
          </td>
        </tr>
      )}
      <tr onClick={onOpen} className="border-b border-[#F0ECE6] last:border-0 cursor-pointer hover:bg-[#FBF8F2]">
        <td className="px-4 py-2.5">
          <b>{p.name}</b> {p.empNo && <span className="text-[#9CA3AF]">· {p.empNo}</span>}
          {p.settled ? (
            <span className="ml-1.5 rounded border border-[#BFD9AE] bg-[#F2F7EE] px-1.5 text-[10px] font-semibold text-[#3B6D11]">
              Settled · RM {((p.earnedSen ?? 0) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2 })}
            </span>
          ) : periodFinished && p.kpiCount > 0 ? (
            <span className="ml-1.5 rounded border border-[#E2DDD8] bg-[#FAF9F7] px-1.5 text-[10px] text-[#9CA3AF]">
              Not settled
            </span>
          ) : null}
        </td>
        <td className="px-3 py-2.5 text-right text-[#9CA3AF] tabular-nums">{p.kpiCount}</td>
        <td className="px-3 py-2.5 text-right tabular-nums text-[#9CA3AF]">
          {/* Last month's score, and the change written out (owner review: "42.2 ↑22.3" was ambiguous). */}
          {p.prevScore == null ? "—" : p.prevScore}
          {p.delta != null && (
            <span className="block text-[10.5px]" style={{ color: p.delta >= 0 ? "#3B6D11" : "#9A3A2D" }}>
              {p.delta >= 0 ? "+" : "−"}{Math.abs(p.delta)} this month vs last
            </span>
          )}
        </td>
        <td className="px-4 py-2.5 text-right font-bold tabular-nums" style={{ color: scoreColour(p.score) }}>
          {p.score ?? "—"}
        </td>
      </tr>
    </>
  );
}

function SurveyLinkMaker({
  kpiKey, period, assignedTo,
}: {
  kpiKey: string;
  period: string;
  assignedTo: Array<{ userId: string; name: string }>;
}) {
  const [userId, setUserId] = useState<string>(assignedTo[0]?.userId ?? "");
  const [customerName, setCustomerName] = useState("");
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const generate = async () => {
    if (!userId || busy) return;
    setBusy(true);
    setErr(null);
    setCopied(false);
    try {
      const r = await fetch(`/api/kpi/survey/${kpiKey}/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId, period, customerName: customerName.trim() || undefined,
        }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        success?: boolean; data?: { url?: string }; error?: string;
      };
      if (!r.ok || !j.success || !j.data?.url) {
        setErr(j.error || "Could not generate a link.");
        return;
      }
      setUrl(j.data.url);
    } catch {
      setErr("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  if (assignedTo.length === 0) {
    return (
      <p className="text-[11.5px] text-[#9CA3AF]">
        Assign this KPI to someone before generating a customer link.
      </p>
    );
  }

  return (
    <div className="rounded-md border border-[#E2DDD8] bg-white p-2.5 space-y-2">
      <p className="text-[11.5px] font-semibold text-[#1F1D1B]">
        Send a customer this survey
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={userId}
          onChange={(e) => { setUserId(e.target.value); setUrl(null); }}
          aria-label="Who is being measured"
          className="h-7 rounded-md border border-[#E2DDD8] bg-white px-2 text-[11.5px]"
        >
          {assignedTo.map((a) => (
            <option key={a.userId} value={a.userId}>{a.name}</option>
          ))}
        </select>
        <input
          value={customerName}
          onChange={(e) => { setCustomerName(e.target.value); setUrl(null); }}
          placeholder="Customer name (optional)"
          aria-label="Customer name"
          className="h-7 min-w-[11rem] flex-1 rounded-md border border-[#E2DDD8] bg-white px-2 text-[11.5px]"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => void generate()}
          className="h-7 rounded-md bg-[#6B5C32] px-3 text-[11.5px] font-semibold text-white disabled:opacity-50"
        >
          {busy ? "Generating..." : "Generate link"}
        </button>
      </div>
      {err && <p className="text-[11px] text-[#9A3A2D]">{err}</p>}
      {url && (
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded bg-[#F6F2EC] px-2 py-1 text-[11px] text-[#3A3733]">
            {url}
          </code>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(url).then(
                () => setCopied(true),
                () => setCopied(false),
              );
            }}
            className="h-7 rounded-md border border-[#E2DDD8] px-2.5 text-[11px] font-semibold text-[#6B5C32]"
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      {url && (
        <p className="text-[11px] text-[#9CA3AF]">
          One customer, one link, {period}. It can be answered once and expires
          in 30 days — generate a new one for the next customer.
        </p>
      )}
    </div>
  );
}

type DeliveryStatus = "LATE" | "EARLY" | "ON_TIME";
const DELIVERY_STATUS: Record<DeliveryStatus, { label: string; cls: string }> = {
  LATE: { label: "Late", cls: "bg-[#F9E4E0] text-[#9A3A2D]" },
  EARLY: { label: "Early", cls: "bg-[#E3EEDA] text-[#3B6D11]" },
  ON_TIME: { label: "On time", cls: "bg-[#EDE7DA] text-[#5A5550]" },
};

/** Whole days between two YYYY-MM-DD dates (b − a). */
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/**
 * The delivery KPI's orders, opened in place on the card. Tap the summary line
 * and every order fully delivered that month is listed with its Late / Early / On time
 * tag, filterable by tag. Same query as the score, so the counts match it.
 */
function DeliveryOrderList({ period, evidence, urgentDays }: {
  period: string; evidence: string; urgentDays?: number;
}) {
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState<DeliveryStatus | "ALL" | "URGENT">("ALL");
  const { data, loading, error } = useCachedJson<{
    data?: Array<{
      id: string; companySOId: string | null; customerName: string | null;
      customerDeliveryDate: string | null; deliveredOn: string | null; status: DeliveryStatus;
      leadDays: number | null;
    }>;
  }>(open ? `/api/sales-orders/late-to-customer?period=${period}&all=1` : "");
  const rows = data?.data ?? [];
  const isUrgent = (r: (typeof rows)[number]) =>
    urgentDays != null && r.leadDays != null && r.leadDays <= urgentDays;
  // Urgent orders are scored apart, so Late / Early / On time count only the
  // others and match the card; Urgent lists them on their own.
  const pick = (s: DeliveryStatus | "ALL" | "URGENT") =>
    s === "ALL" ? rows : s === "URGENT" ? rows.filter(isUrgent) : rows.filter((r) => r.status === s && !isUrgent(r));
  const shown = pick(show);

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="text-left text-[12px] font-medium text-[#5A5550] hover:text-[#1F1D1B]"
      >
        {evidence}{" "}
        <span className="text-[11px] text-[#6B5C32] underline decoration-dotted whitespace-nowrap">
          {open ? "Hide orders" : "Show orders"}
        </span>
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-[#E2DDD8] bg-[#FCFBF8]">
          {loading && !rows.length ? (
            <Skeleton height={80} />
          ) : error ? (
            <p className="p-3 text-[11.5px] text-[#9A3A2D]">Could not load the orders: {error}</p>
          ) : rows.length === 0 ? (
            <p className="p-3 text-[11.5px] text-[#9CA3AF]">No orders fully delivered in {period}.</p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5 border-b border-[#E2DDD8] p-2">
                {(["ALL", "LATE", "EARLY", "ON_TIME", "URGENT"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setShow(s)}
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] ${
                      show === s
                        ? "border-[#6B5C32] bg-[#6B5C32] text-white font-semibold"
                        : "border-[#E2DDD8] bg-white text-[#5A5550]"
                    }`}
                  >
                    {s === "ALL" ? "All" : s === "URGENT" ? "Urgent" : DELIVERY_STATUS[s].label} {pick(s).length}
                  </button>
                ))}
              </div>
              <ul className="max-h-80 overflow-y-auto divide-y divide-[#EFEBE4]">
                {shown.map((r) => {
                  const diff =
                    r.customerDeliveryDate && r.deliveredOn
                      ? daysBetween(r.customerDeliveryDate, r.deliveredOn)
                      : 0;
                  return (
                    <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-[11.5px]">
                      <Link to={`/sales/${r.id}`} className="font-semibold text-[#6B5C32] underline decoration-dotted">
                        {r.companySOId || r.id}
                      </Link>
                      <span className="min-w-0 flex-1 truncate text-[#3A3733]">{r.customerName || "—"}</span>
                      <span className="text-[#9CA3AF] tabular-nums">
                        promised {r.customerDeliveryDate ?? "—"} · delivered {r.deliveredOn ?? "—"}
                      </span>
                      {isUrgent(r) && (
                        <span
                          title={`Promised ${r.leadDays} day(s) after the order date`}
                          className="rounded-full bg-[#FBEFD5] px-2 py-0.5 text-[10.5px] font-semibold text-[#8A5A00]"
                        >
                          Urgent
                        </span>
                      )}
                      <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${DELIVERY_STATUS[r.status].cls}`}>
                        {DELIVERY_STATUS[r.status].label}
                        {diff !== 0 && ` ${Math.abs(diff)}d`}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The delivery KPI's scoring numbers, editable by Super Admin. One set for the
 * whole company. Saving refetches the library, so the explanation above it is
 * rebuilt from the new numbers.
 */
function DeliveryRulesEditor({ item }: { item: LibItem }) {
  const [form, setForm] = useState({
    penaltyPerPct: String(item.penaltyPerPct ?? 10),
    earlyStepPct: String(item.earlyStepPct ?? 10),
    earlyBonusPerStep: String(item.earlyBonusPerStep ?? 1),
    earlyMaxBonus: String(item.earlyMaxBonus ?? 5),
    urgentDays: String(item.urgentDays ?? 7),
    urgentBasePoints: String(item.urgentBasePoints ?? 5),
    urgentStepPct: String(item.urgentStepPct ?? 10),
    urgentPointsPerStep: String(item.urgentPointsPerStep ?? 5),
    urgentFullPoints: String(item.urgentFullPoints ?? 60),
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const num = (key: keyof typeof form, label: string) => (
    <input
      type="number"
      min={0}
      max={100}
      step="any"
      inputMode="decimal"
      aria-label={label}
      value={form[key]}
      onChange={(e) => { setForm({ ...form, [key]: e.target.value }); setMsg(""); }}
      className="mx-1 h-7 w-14 rounded-md border border-[#E2DDD8] bg-white px-1.5 text-right text-[11.5px] tabular-nums"
    />
  );

  const save = async () => {
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch(`/api/kpi/rules/${item.key}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)]))),
      });
      const j = (await r.json()) as { success?: boolean; error?: string };
      if (!r.ok || !j.success) throw new Error(j.error || "Could not save the rules");
      setMsg("Saved. Every month not yet settled now uses these numbers.");
      invalidateCachePrefix("/api/kpi");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Could not save the rules");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 rounded-lg border border-[#E2DDD8] bg-white p-3 space-y-2">
      <p className="text-[11.5px] font-semibold text-[#1F1D1B]">Scoring rules (applies to everyone)</p>
      <p className="text-[11.5px] text-[#3A3733] leading-loose">
        Lose{num("penaltyPerPct", "Points lost per 1% late")}points for every 1% of orders shipped late, even below 0.
      </p>
      <p className="text-[11.5px] text-[#3A3733] leading-loose">
        Win back{num("earlyBonusPerStep", "Bonus points per step")}point(s) for every
        {num("earlyStepPct", "Early % per step")}% shipped early, up to
        {num("earlyMaxBonus", "Most bonus points")}points. The score never goes above 100.
      </p>
      <p className="text-[11.5px] text-[#3A3733] leading-loose">
        An order promised within{num("urgentDays", "Urgent order days")}days of its order date is urgent.
        Urgent orders are left out of the late and early % and scored on their own share delivered on time or early.
      </p>
      <p className="text-[11.5px] text-[#3A3733] leading-loose">
        Urgent orders earn{num("urgentBasePoints", "Urgent points at 0 percent")}points at 0% on time or early, plus
        {num("urgentPointsPerStep", "Urgent points per step")}point(s) for every
        {num("urgentStepPct", "Urgent percent per step")}%, and
        {num("urgentFullPoints", "Urgent points at 100 percent")}points at 100%.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          className="h-7 rounded-md bg-[#6B5C32] px-3 text-[11.5px] font-semibold text-white disabled:opacity-50"
        >
          {busy ? "Saving..." : "Save rules"}
        </button>
        {msg && <span className="text-[11px] text-[#5A5550]">{msg}</span>}
      </div>
    </div>
  );
}

/**
 * A supervisor-rated KPI: the guide everyone can read, and — for Super Admin —
 * the box to score it in.
 *
 * The employee sees the guide whether or not they have been rated, because the
 * point of writing the bands down is that the score is not a surprise at month
 * end. When no rating exists yet the card says so; it does not show a zero.
 */
function RatingBlock({
  line, canRate, onSave, notePlaceholder,
}: {
  line: Line;
  canRate: boolean;
  onSave: (kpiKey: string, score: number, note: string) => Promise<void>;
  notePlaceholder?: string;
}) {
  const [score, setScore] = useState<string>(
    line.actual === null ? "" : String(line.actual),
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async () => {
    const n = Number(score);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      setErr("Score must be between 0 and 100");
      return;
    }
    if (!note.trim()) {
      setErr("Write the reason — the employee sees it");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await onSave(line.key, n, note.trim());
      setNote("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the rating");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 border-t border-[#F0ECE6] pt-2.5 space-y-2">
      {(line.ratingGuide?.length ?? 0) > 0 && (
        <div>
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
            How this is scored
          </p>
          <ul className="mt-1 space-y-0.5">
            {line.ratingGuide!.map((g) => (
              <li key={g} className="text-[11.5px] text-[#5A5550]">
                {g}
              </li>
            ))}
          </ul>
        </div>
      )}

      {line.actual === null && !canRate && (
        <p className="text-[11.5px] text-[#9CA3AF]">
          Not yet rated for this month.
        </p>
      )}

      {canRate && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={0}
              max={100}
              value={score}
              onChange={(e) => setScore(e.target.value)}
              placeholder="0–100"
              className="w-20 rounded border border-[#E5E0D8] px-2 py-1 text-[12px]"
            />
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={notePlaceholder ?? "Reason — the employee sees this"}
              className="flex-1 min-w-0 rounded border border-[#E5E0D8] px-2 py-1 text-[12px]"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit()}
              className="rounded bg-[#1F1D1B] px-2.5 py-1 text-[11.5px] font-semibold text-white disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
          {err && <p className="text-[11px] text-[#9A3A2D]">{err}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * The tickable items behind a checklist KPI.
 *
 * The list itself comes from the code catalogue, so the denominator cannot be
 * changed by anyone being measured against it; only the ticks are data. Only a
 * Super Admin ticks; the person being measured sees the boxes read-only.
 */
function ChecklistBlock({
  kpiKey, items, period, userId, locked, canTick, onTick,
}: {
  kpiKey: string; items: string[]; period: string; userId: string; locked: boolean; canTick: boolean;
  onTick: (kpiKey: string, itemIndex: number, done: boolean) => Promise<void>;
}) {
  const url = `/api/kpi/checklist/${kpiKey}?period=${period}${userId ? `&userId=${userId}` : ""}`;
  const { data } = useCachedJson<{ data?: Array<{ itemIndex: number; done: boolean }> }>(url);
  const done = new Set((data?.data ?? []).filter((t) => t.done).map((t) => t.itemIndex));

  return (
    <div className="mt-3 border-t border-[#F0ECE6] pt-2.5 space-y-1">
      {items.map((it, i) => (
        <label key={it} className="flex items-start gap-2 text-[11.5px]">
          <input
            type="checkbox"
            checked={done.has(i)}
            disabled={locked || !canTick}
            onChange={(e) => void onTick(kpiKey, i, e.target.checked)}
            className="mt-0.5"
          />
          <span className={done.has(i) ? "text-[#5A5550]" : ""}>{it}</span>
        </label>
      ))}
      {locked ? (
        <p className="text-[10.5px] text-[#9CA3AF]">This month is settled — items are locked.</p>
      ) : !canTick && (
        <p className="text-[10.5px] text-[#9CA3AF]">Items are ticked by Super Admin.</p>
      )}
    </div>
  );
}
