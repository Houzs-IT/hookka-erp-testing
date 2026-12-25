// What each department still has to make, and the way to put it on a
// production order. Used by MRP (WIP tab) and by Production Orders > New.
//   to make = open orders - finished stock - already on a production order
// More than the orders need may be made: the rest goes to WIP stock.
import { LoadFailed } from "@/components/load-failed";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import {
  categoriesFor, changePick, firstPick, missingField, modelKey, specialsFor, spareChoices, wipLine,
  type FgOptions, type PickField, type SpareCatalog, type SpareModel, type SparePick,
} from "@/lib/spare-wip-options";
import { useNavGuard } from "@/lib/use-nav-guard";
import { usePermissions } from "@/lib/use-permission";
import { canMakeStock } from "@/lib/work-order-code";
import { shareLines, splitLines, spreadStock, toMakeUpTo } from "@/lib/work-order-split";
import { DEPTS, TOUCHED, createOrder, deptLabel, dmy, type CreateLine, type NeedOrder, type NeedResponse, type NeedRow } from "./shared";
import type { WorkOrderMaterialsResult } from "@/lib/work-order-types";

type Extra = { uid: number; dept: string; pick: SparePick; qty: string };
/** What was typed for one row; kept while other departments are open. */
type Typed = { dept: string; key: string; qty: string; toMake: number; into?: number };
type Row = NeedRow & { ordersText: string; nowQty: number };
const FIELDS: { key: PickField; label: string }[] = [
  { key: "model", label: "Model" }, { key: "part", label: "Part" }, { key: "size", label: "Size" }, { key: "height", label: "Total height" },
  { key: "divan", label: "Divan height" }, { key: "fabric", label: "Fabric" },
];
const ORDER_STATUS: Record<NeedOrder["status"], string> = { OPEN: "To make", ON_ORDER: "On a production order", SENT: "Sent" };
const sel = "h-7 max-w-[170px] rounded-md border border-[#E2DDD8] bg-white px-1.5 text-xs";
const whole = (v: string): number | null => (/^\d+$/.test(v.trim()) ? Number(v) : null);

export function WipNeed({ source }: { source: "MRP" | "MANUAL" }) {
  const { toast } = useToast();
  const navigate = useNavigate();
  const canCreate = usePermissions().hasPermission("production-orders", "create");
  const [dept, setDept] = useState("WOOD_CUT");
  const [typed, setTyped] = useState<Record<string, Typed>>({});
  const [allExtras, setExtras] = useState<Extra[]>([]);
  const [dueDate, setDueDate] = useState("");
  const [split, setSplit] = useState("");
  // Only the orders due up to this day; the later ones wait for the next round.
  const [upTo, setUpTo] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // One id per exact set of lines: a retry is not created twice.
  const sent = useRef(new Map<string, string>());
  const uid = useRef(0);
  // The rows left by the grid's own search and column filters.
  const shown = useRef<Row[] | null>(null);
  const { data, loading, failure, refresh } = useCachedJson<NeedResponse>(`/api/work-orders/need?dept=${dept}`, 30);
  const allowStock = canMakeStock(dept);
  const extras = allExtras.filter((x) => x.dept === dept);
  const idOf = (key: string) => `${dept}|${key}`;
  const type = (r: NeedRow, qty: string) => setTyped((t) => ({ ...t, [idOf(r.key)]: { ...t[idOf(r.key)], dept, key: r.key, qty, toMake: r.toMakeQty } }));
  /** The rows ticked in the list. The buttons above work on these alone. */
  const [ticked, setTicked] = useState<Row[]>([]);
  const share = (into: number) => setTyped((t) => {
    const next = { ...t };
    for (const r of ticked) {
      const now = next[idOf(r.key)];
      const qty = (whole(now?.qty ?? "") ?? 0) > 0 ? now!.qty : String(r.nowQty);
      next[idOf(r.key)] = { dept, key: r.key, qty, toMake: r.toMakeQty, into };
    }
    return next;
  });

  const { data: modelsResp } = useCachedJson<{ data?: Pick<SpareCatalog, "models" | "config"> }>(allowStock ? "/api/stock-adjustments/spare-options" : null);
  const { data: fgResp } = useCachedJson<{ data?: FgOptions }>(allowStock ? "/api/stock-adjustments/fg-options" : null);
  const [loaded, setLoaded] = useState<SpareCatalog["loaded"]>({});
  const catalog = useMemo<SpareCatalog | null>(() => (modelsResp?.data && fgResp?.data ? { ...modelsResp.data, fg: fgResp.data, loaded } : null), [modelsResp, fgResp, loaded]);

  /** Only parts that this department makes can be picked. */
  const settle = useCallback((cat: SpareCatalog, p: SparePick): SparePick => {
    const parts = cat.loaded[modelKey(p.category, p.model)]?.parts.filter((x) => x.depts.some((d) => d.deptCode === dept)) ?? [];
    if (!parts.length) return p;
    const next = parts.some((x) => x.id === p.part) ? p : changePick(cat, p, { part: parts[0].id });
    return changePick(cat, next, { dept });
  }, [dept]);
  const loadModel = useCallback(async (cat: SpareCatalog, category: string, model: string) => {
    const key = modelKey(category, model);
    if (!model || cat.loaded[key]) return;
    try {
      const res = await fetch(`/api/stock-adjustments/spare-options?category=${encodeURIComponent(category)}&model=${encodeURIComponent(model)}`);
      const part = ((await res.json()) as { data?: SpareModel }).data;
      if (!res.ok || !part) throw new Error();
      setLoaded((prev) => ({ ...prev, [key]: part }));
      setExtras((prev) => prev.map((x) => (x.dept === dept && x.pick.category === category && x.pick.model === model ? { ...x, pick: settle({ ...cat, loaded: { ...cat.loaded, [key]: part } }, x.pick) } : x)));
    } catch {
      toast.error(`Couldn't load the parts of ${model}. Pick it again.`);
    }
  }, [settle, toast, dept]);
  function changeExtra(x: Extra, change: Partial<SparePick>) {
    if (!catalog) return;
    const pick = settle(catalog, change.category ? firstPick(catalog, change.category) : changePick(catalog, x.pick, change));
    void loadModel(catalog, pick.category, pick.model);
    setExtras((prev) => prev.map((e) => (e.uid === x.uid ? { ...e, pick } : e)));
  }
  function addExtra() {
    if (!catalog) return;
    const pick = settle(catalog, firstPick(catalog, "SOFA"));
    void loadModel(catalog, pick.category, pick.model);
    setExtras((prev) => [...prev, { uid: ++uid.current, dept, pick, qty: "1" }]);
  }

  // A line leaves the list once everything it needs is ordered or in stock.
  const [showAll, setShowAll] = useState(false);
  const allRows = useMemo<Row[]>(() => (data?.data ?? []).map((r) => ({ ...r, nowQty: toMakeUpTo(r, upTo), ordersText: [...new Set(r.orders.map((o) => o.poNo))].join(", ") })), [data, upTo]);
  // A row with a typed count never leaves the list: it would be created unseen.
  const rows = useMemo(() => (showAll ? allRows : allRows.filter((r) => r.nowQty > 0 || !!typed[`${dept}|${r.key}`]?.qty.trim())), [allRows, showAll, typed, dept]);
  const covered = allRows.filter((r) => r.nowQty === 0).length;
  // Still to make as the list says now; for another department, as last seen.
  const toMakeOf = (t: Typed): number => (t.dept === dept ? (data?.data?.find((r) => r.key === t.key)?.toMakeQty ?? t.toMake) : t.toMake);
  const problem = (t: Typed | undefined): string => {
    if (!t?.qty.trim()) return "";
    const n = whole(t.qty);
    if (n === null) return "Whole number";
    return !canMakeStock(t.dept) && n > toMakeOf(t) ? `At most ${toMakeOf(t)}: ${deptLabel(t.dept)} follows the order` : "";
  };
  const extraProblem = (x: Extra): string => {
    if (!catalog) return "Loading…";
    const parts = catalog.loaded[modelKey(x.pick.category, x.pick.model)]?.parts;
    if (parts && !parts.some((p) => p.depts.some((d) => d.deptCode === x.dept))) return `${x.pick.model} has no ${deptLabel(x.dept)} work`;
    const missing = missingField(catalog, x.pick);
    if (missing) return `Pick the ${(FIELDS.find((f) => f.key === missing)?.label ?? missing).toLowerCase()}`;
    return whole(x.qty) ? "" : "Quantity 1 or more";
  };
  const picked = Object.values(typed).filter((t) => (whole(t.qty) ?? 0) > 0);
  const wrong = Object.values(typed).some((t) => problem(t)) || allExtras.some((x) => extraProblem(x));
  const sum = (ps: Typed[], xs: Extra[]) => ps.reduce((n, t) => n + Number(t.qty), 0) + xs.reduce((n, x) => n + (whole(x.qty) ?? 0), 0);
  const here = picked.filter((t) => t.dept === dept);
  const total = sum(picked, allExtras);
  const toStock = here.reduce((n, t) => n + Math.max(0, Number(t.qty) - toMakeOf(t)), 0) + sum([], extras);
  const plan = DEPTS.map(([code]) => ({ code, pieces: sum(picked.filter((t) => t.dept === code), allExtras.filter((x) => x.dept === code)) })).filter((d) => d.pieces > 0);
  useNavGuard(total > 0 && !saving, "The production order is not created yet. Leave without creating it?");
  // Opened once the counts are cleared, or the guard above would stop it.
  const [created, setCreated] = useState("");
  const opened = useRef("");
  useEffect(() => {
    if (!created || opened.current === created) return;
    opened.current = created;
    navigate(created);
  }, [created, navigate]);

  const linesOf = (code: string): CreateLine[] => [
    ...picked.filter((t) => t.dept === code).map((t) => ({ needKey: t.key, qty: Number(t.qty), stockQty: Math.max(0, Number(t.qty) - toMakeOf(t)) })),
    ...allExtras.filter((x) => x.dept === code).map((x) => ({ pick: wipLine(x.pick), qty: Number(x.qty) })),
  ];
  // The check is about exactly these pieces: gone as soon as one changes.
  const [checked, setChecked] = useState<{ key: string; found: { dept: string; result: WorkOrderMaterialsResult }[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const planKey = JSON.stringify(plan.map((d) => [d.code, linesOf(d.code)]));
  const materials = checked?.key === planKey ? checked.found : null;
  async function checkMaterials() {
    setChecking(true);
    try {
      const found = [];
      for (const { code } of plan) {
        const res = await fetch("/api/work-orders/materials", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dept: code, lines: linesOf(code) }) });
        const j = (await res.json()) as { data?: WorkOrderMaterialsResult; error?: string; errors?: { line: number; message: string }[] };
        if (!res.ok || !j.data) { toast.error(`${deptLabel(code)}: ${[j.error ?? "The materials could not be checked.", ...(j.errors ?? []).slice(0, 3).map((e) => `Line ${e.line}: ${e.message}`)].join(" ")}`); return; }
        found.push({ dept: code, result: j.data });
      }
      setChecked({ key: planKey, found });
    } catch { toast.error("Network problem. The materials were not checked."); } finally { setChecking(false); }
  }

  function changeDept(next: string) {
    shown.current = null; setDept(next); setOpen(null); setTicked([]);
  }

  // How many orders this makes: per department, and per `split` pieces.
  // A row shared between people goes on that many orders, each with its barcode.
  const jobs = plan.flatMap(({ code }) =>
    shareLines(linesOf(code).map((line) => ({ line, into: (line.needKey && typed[`${code}|${line.needKey}`]?.into) || 1 })))
      .flatMap((g) => splitLines(g, whole(split) ?? 0)).reduce(spreadStock(linesOf(code)), []).map((lines) => ({ code, lines })));

  /** Takes what was just ordered off the typed counts. */
  function ordered(code: string, lines: CreateLine[]) {
    const got = new Map<string, number>();
    for (const l of lines) { const k = l.needKey ?? JSON.stringify(l.pick); got.set(k, (got.get(k) ?? 0) + (l.qty ?? 0)); }
    const left = (k: string, qty: string) => { const take = Math.min(Number(qty), got.get(k) ?? 0); got.set(k, (got.get(k) ?? 0) - take); return Number(qty) - take; };
    setTyped((t) => Object.fromEntries(Object.entries(t).flatMap(([id, v]) => { const n = v.dept === code ? left(v.key, v.qty) : 1; return n > 0 ? [[id, v.dept === code ? { ...v, qty: String(n) } : v]] : []; })));
    setExtras((p) => p.flatMap((x) => { if (x.dept !== code) return [x]; const n = left(JSON.stringify(wipLine(x.pick)), x.qty); return n > 0 ? [{ ...x, qty: String(n) }] : []; }));
  }

  /** One production order per department (or more, when split); a department
   *  that fails keeps its lines and the others go on. */
  async function submit(markSent: boolean) {
    setSaving(true);
    const done: { id: string; orderNo: string }[] = [], failed: string[] = [], stopped = new Set<string>();
    for (const { code, lines } of jobs) {
      if (stopped.has(code)) continue;
      const input = { dept: code, source, markSent, ...(dueDate ? { dueDate } : {}), lines };
      const body = JSON.stringify(input, (k, v) => (k === "stockQty" ? undefined : v));
      if (!sent.current.has(body)) sent.current.set(body, crypto.randomUUID());
      const j = await createOrder({ ...input, requestId: sent.current.get(body)! });
      if (!j.success || !j.data?.id) {
        stopped.add(code);
        failed.push(`${deptLabel(code)}: ${j.success ? "every piece is already on another production order." : [j.error, ...(j.errors ?? []).map((e) => `Line ${e.line}: ${e.message}`)].filter(Boolean).join(" ")}`);
        continue;
      }
      sent.current.delete(body);
      done.push({ id: j.data.id, orderNo: j.data.orderNo ?? "" });
      ordered(code, lines);
    }
    setSaving(false);
    for (const p of TOUCHED) invalidateCachePrefix(p);
    if (done.length) toast.success(`${done.map((d) => d.orderNo).join(", ")} created.`);
    if (failed.length) { toast.error(failed.join(" ")); refresh(); return; }
    setCreated(done.length === 1 ? `/production/orders/${done[0].id}` : `/production/orders?new=${done.map((d) => d.id).join(",")}`);
  }

  const columns: Column<Row>[] = [
    { key: "wipCode", label: "WIP", width: "260px", sortable: true, render: (_v, r) => (
      <button type="button" className="text-left text-sm font-medium text-[#1F1D1B] hover:underline" aria-expanded={open === r.key} onClick={() => setOpen(open === r.key ? null : r.key)}>{r.wipCode}</button>
    ) },
    { key: "model", label: "Model", width: "90px", sortable: true },
    { key: "category", label: "Category", width: "95px", sortable: true },
    { key: "partName", label: "Part", width: "130px", sortable: true },
    { key: "special", label: "Special order", width: "150px", sortable: true, render: (_v, r) => <span className="text-xs font-medium text-[#9A3A2D]">{r.special}</span> },
    { key: "sizeLabel", label: "Size", width: "80px", sortable: true },
    { key: "fabricCode", label: "Fabric", width: "110px", sortable: true, defaultHidden: allowStock },
    { key: "needQty", label: "Orders need", width: "100px", align: "right", sortable: true },
    { key: "stockQty", label: "In stock", width: "85px", align: "right", sortable: true },
    { key: "onOrderQty", label: "On order", width: "85px", align: "right", sortable: true },
    { key: "nowQty", label: "To make", width: "95px", align: "right", sortable: true, render: (_v, r) => <><b className={r.nowQty ? "text-[#9A3A2D]" : "text-[#4F7C3A]"}>{r.nowQty}</b>{r.nowQty !== r.toMakeQty && <span className="text-xs text-[#6B7280]" title="All dates"> of {r.toMakeQty}</span>}</> },
    { key: "firstDue", label: "Expected DD", width: "110px", sortable: true, render: (_v, r) => dmy(r.firstDue) },
    { key: "firstDelivery", label: "Customer DD", width: "115px", sortable: true, render: (_v, r) => dmy(r.firstDelivery) },
    ...(canCreate ? [{ key: "make", label: "Make now", width: "170px", render: (_v: unknown, r: Row) => {
      const t = typed[idOf(r.key)], n = whole(t?.qty ?? "") ?? 0, over = n - r.toMakeQty, bad = problem(t);
      return (
        <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <Input type="number" min="0" inputMode="numeric" aria-label={`Make ${r.wipCode}`} value={t?.qty ?? ""} disabled={saving} onChange={(e) => type(r, e.target.value)} className="h-7 w-20 px-2 text-xs" />
          {bad ? <span className="text-[11px] text-[#9A3A2D]">{bad}</span> : n > 0 && over > 0 ? <span className="text-[11px] text-[#6B5C32]">{over} to stock</span> : null}
          {n > 1 && (t?.into ?? 1) > 1 && <span className="ml-1 text-[11px] text-[#6B5C32]">on {Math.min(n, t!.into!)} orders</span>}
        </div>
      );
    } } as Column<Row>] : []),
    { key: "ordersText", label: "Orders", width: "260px" },
  ];
  const detail = rows.find((r) => r.key === open);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Department">
        {DEPTS.map(([code, label]) => (
          <button key={code} type="button" aria-pressed={dept === code} onClick={() => changeDept(code)} className={`rounded-full border px-2.5 py-0.5 text-xs ${dept === code ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#6B7280] hover:bg-[#F0ECE9]"}`}>
            {(plan.find((d) => d.code === code)?.pieces ?? 0) > 0 && <b className="mr-1">+{plan.find((d) => d.code === code)!.pieces}</b>}{label}{data?.counts?.[code] != null && <span className="opacity-70"> ({data.counts[code]})</span>}
          </button>
        ))}
      </div>
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>{deptLabel(dept)}{data?.data && `: ${rows.reduce((n, r) => n + r.nowQty, 0)} to make`}{upTo && ` by ${dmy(upTo)}`}</CardTitle>
            {canCreate && (
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-[#6B7280]" title="Leave empty for every order. Goes by the Expected DD.">Orders due up to <Input type="date" value={upTo} onChange={(e) => { shown.current = null; setTicked([]); setUpTo(e.target.value); }} className="h-8 w-36 text-xs" /></label>
                <label className="flex items-center gap-1.5 text-xs text-[#6B7280]">Production date <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="h-8 w-36 text-xs" /></label>
                <label className="flex items-center gap-1.5 text-xs text-[#6B7280]" title="Leave empty for one order; over 1000 pieces it is split by itself">Pieces per order <Input type="number" min="1" value={split} placeholder="All" onChange={(e) => setSplit(e.target.value)} className="h-8 w-20 text-xs" /></label>
                <Button variant="outline" size="sm" disabled={saving || !rows.some((r) => r.nowQty)} onClick={() => (ticked.length ? ticked : shown.current ?? rows).filter((r) => r.nowQty).forEach((r) => type(r, String(r.nowQty)))}>{ticked.length ? `Fill in ${ticked.length} ticked` : "Fill in all to make"}</Button>
                {ticked.length > 0 && (
                  <label className="flex items-center gap-1.5 text-xs text-[#6B7280]" title="Two people on the same piece: each gets an order with its own barcode">Share ticked between
                    <select className={sel} value="" disabled={saving} onChange={(e) => share(Number(e.target.value))}>
                      <option value="" hidden>Pick…</option>{[1, 2, 3, 4, 5].map((k) => <option key={k} value={k}>{k === 1 ? "1 order (together)" : `${k} orders`}</option>)}
                    </select></label>
                )}
                <Button variant="outline" size="sm" disabled={saving || checking || wrong || !total} onClick={() => void checkMaterials()}>{checking ? "Checking…" : "Check materials"}</Button>
                <Button variant="outline" size="sm" disabled={saving || wrong || !total} onClick={() => void submit(false)}>{jobs.length > 1 ? `Create ${jobs.length} orders` : "Create"}</Button>
                <Button size="sm" disabled={saving || wrong || !total} onClick={() => void submit(true)} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]">{saving ? "Creating…" : jobs.length > 1 ? `Create ${jobs.length} and mark sent (${total})` : `Create and mark sent (${total})`}</Button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-[#6B7280]">
            {allowStock ? "You can make more than the orders need. The rest goes to stock and the next order that fits uses it." : `${deptLabel(dept)} follows the order, so only pieces for orders can be made.`}
            {plan.length > 1 && <span className="ml-1">Each department gets its own: {plan.map((d) => `${deptLabel(d.code)} ${d.pieces}`).join(", ")}.</span>}
            {covered > 0 && <label className="ml-2 inline-flex items-center gap-1"><input type="checkbox" checked={showAll} onChange={(e) => { shown.current = null; setTicked([]); setShowAll(e.target.checked); }} />Also show the {covered} {upTo ? "due later, ordered or in stock" : "already ordered or in stock"}</label>}
            {toStock > 0 && <b className="ml-1 text-[#6B5C32]">{toStock} will go to stock.</b>}
          </p>
          {materials?.map(({ dept: d, result }) => <MaterialCheck key={d} name={deptLabel(d)} result={result} />)}
          {!data && !loading && failure ? <LoadFailed onRetry={refresh} /> : data?.error ? <p className="text-sm text-[#9A3A2D]">{data.error}</p> : loading && !rows.length ? <p className="text-xs text-[#6B7280]">Loading…</p> : <DataGrid columns={columns} data={rows} keyField="key" gridId="work-order-need" selectable={canCreate} onSelectionChange={setTicked} onFilteredDataChange={(r) => { shown.current = r; }} />}
          {detail && (
            <div className="rounded-md border border-[#E2DDD8] p-3">
              <div className="mb-2 flex items-center justify-between text-sm font-semibold">{detail.wipCode}: orders<button type="button" aria-label="Close" onClick={() => setOpen(null)}><X className="h-4 w-4" /></button></div>
              <table className="w-full text-xs"><tbody>
                {detail.orders.map((o) => (
                  <tr key={o.jobCardId} className="border-t border-[#F0ECE8]"><td className="py-1 font-medium">{o.poNo}</td><td>{o.customer}</td><td>{dmy(o.due)}</td><td className="text-right tabular-nums">{o.qty}</td><td className="pl-4 text-[#6B7280]">{ORDER_STATUS[o.status]}</td></tr>
                ))}
              </tbody></table>
            </div>
          )}
          {canCreate && allowStock && extras.map((x) => {
            const bad = extraProblem(x);
            return (
              <div key={x.uid} className="flex flex-wrap items-end gap-2 rounded-md border border-[#E2DDD8] p-2">
                {catalog && (
                  <label className="text-[11px] text-[#6B7280]">Category<br />
                    <select className={sel} value={x.pick.category} onChange={(e) => changeExtra(x, { category: e.target.value })}>{categoriesFor(catalog).map((c) => <option key={c}>{c}</option>)}</select>
                  </label>
                )}
                {catalog && FIELDS.map(({ key, label }) => {
                  const options = spareChoices(catalog, x.pick)[key].filter((o) => key !== "part" || catalog.loaded[modelKey(x.pick.category, x.pick.model)]?.parts.find((p) => p.id === o.value)?.depts.some((d) => d.deptCode === dept));
                  return options.length === 0 ? null : (
                    <label key={key} className="text-[11px] text-[#6B7280]">{label}<br />
                      <select className={sel} value={x.pick[key]} onChange={(e) => changeExtra(x, { [key]: e.target.value })}>
                        {!options.some((o) => o.value === x.pick[key]) && <option value="" hidden>Pick…</option>}
                        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </label>
                  );
                })}
                {catalog && (
                  <label className="text-[11px] text-[#6B7280]">Special<br />
                    <select className={sel} value="" onChange={(e) => { const v = e.target.value; changeExtra(x, { specials: v === "none" ? [] : x.pick.specials.includes(v) ? x.pick.specials.filter((s) => s !== v) : [...x.pick.specials, v] }); }}>
                      <option value="" hidden>{x.pick.specials.join("; ") || "None"}</option><option value="none">None</option>
                      {specialsFor(catalog, x.pick).map((o) => <option key={o} value={o}>{x.pick.specials.includes(o) ? `✓ ${o}` : o}</option>)}
                    </select>
                  </label>
                )}
                <label className="text-[11px] text-[#6B7280]">Quantity<br /><Input type="number" min="1" value={x.qty} onChange={(e) => setExtras((p) => p.map((y) => (y.uid === x.uid ? { ...y, qty: e.target.value } : y)))} className="h-7 w-20 px-2 text-xs" /></label>
                <button type="button" aria-label="Remove line" className="p-1 text-[#9A3A2D]" onClick={() => setExtras((p) => p.filter((y) => y.uid !== x.uid))}><X className="h-4 w-4" /></button>
                {bad && <span className="pb-1 text-xs text-[#9A3A2D]">{bad}</span>}
              </div>
            );
          })}
          {canCreate && allowStock && <Button variant="outline" size="sm" disabled={!catalog || saving} onClick={addExtra}><Plus className="mr-1 h-3.5 w-3.5" />Add a piece not listed</Button>}
        </CardContent>
      </Card>
    </div>
  );
}

/** What the pieces about to be ordered use; the short ones first. */
function MaterialCheck({ name, result }: { name: string; result: WorkOrderMaterialsResult }) {
  const short = result.materials.filter((m) => m.short > 0);
  const n2 = (n: number) => Math.round(n * 100) / 100;
  return (
    <div className={`rounded-md border p-3 text-sm ${short.length ? "border-[#E8D9A8] bg-[#FAEFCB] text-[#7A5B12]" : "border-[#D5E3C4] bg-[#EEF3E4] text-[#4F7C3A]"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <b>{name}: {short.length ? `${short.length} raw material${short.length === 1 ? " is" : "s are"} short` : result.materials.length ? "every raw material is in stock or on a purchase order" : "no raw material is listed for these pieces"}</b>
        {short.length > 0 && <a href="/planning/mrp" target="_blank" rel="noreferrer" className="rounded-md border border-[#D8D1C3] bg-white px-3 py-1 text-xs font-medium text-[#1F1D1B]">Open MRP to Proceed PO</a>}
      </div>
      {short.length > 0 && (
        <table className="mt-2 w-full text-xs"><thead><tr className="text-left"><th className="py-1 font-medium">Material</th><th className="text-right font-medium">Needed</th><th className="text-right font-medium">In stock</th><th className="text-right font-medium">On purchase order</th><th className="text-right font-medium">Short</th></tr></thead>
          <tbody>{short.map((m) => <tr key={m.code} className="border-t border-[#E8D9A8]"><td className="py-1"><b>{m.code}</b> {m.description}</td>{[m.needed, m.stock, m.onPurchaseOrder, m.short].map((v, i) => <td key={i} className="text-right tabular-nums">{n2(v)} {i === 0 && m.uom}</td>)}</tr>)}</tbody></table>
      )}
      {result.notIncluded.map((x) => <p key={x.line} className="mt-1 text-xs">Line {x.line} is not in this check: {x.reason}</p>)}
    </div>
  );
}
