// What each department still has to make, and the way to put it on a
// production order. Used by MRP (WIP tab) and by Production Orders > New.
//   to make = open orders - finished stock - already on a production order
// More than the orders need may be made: the rest goes to WIP stock.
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
import { DEPTS, TOUCHED, createOrder, deptLabel, dmy, type CreateLine, type NeedOrder, type NeedResponse, type NeedRow } from "./shared";

type Extra = { uid: number; dept: string; pick: SparePick; qty: string };
/** What was typed for one row; kept while other departments are open. */
type Typed = { dept: string; key: string; qty: string; toMake: number };
type Row = NeedRow & { ordersText: string };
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
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // One id per exact set of lines: a retry is not created twice.
  const sent = useRef(new Map<string, string>());
  const uid = useRef(0);
  const { data, loading, refresh } = useCachedJson<NeedResponse>(`/api/work-orders/need?dept=${dept}`, 30);
  const allowStock = canMakeStock(dept);
  const extras = allExtras.filter((x) => x.dept === dept);
  const idOf = (key: string) => `${dept}|${key}`;
  const type = (r: NeedRow, qty: string) => setTyped((t) => ({ ...t, [idOf(r.key)]: { dept, key: r.key, qty, toMake: r.toMakeQty } }));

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

  const rows = useMemo<Row[]>(() => (data?.data ?? []).map((r) => ({ ...r, ordersText: [...new Set(r.orders.map((o) => o.poNo))].join(", ") })), [data]);
  const problem = (t: Typed | undefined): string => {
    if (!t?.qty.trim()) return "";
    const n = whole(t.qty);
    if (n === null) return "Whole number";
    return !canMakeStock(t.dept) && n > t.toMake ? `At most ${t.toMake}: ${deptLabel(t.dept)} follows the order` : "";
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
  const toStock = here.reduce((n, t) => n + Math.max(0, Number(t.qty) - t.toMake), 0) + sum([], extras);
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

  function changeDept(next: string) {
    setDept(next); setOpen(null);
  }

  /** One production order per department; a department that fails keeps its lines. */
  async function submit(markSent: boolean) {
    setSaving(true);
    const done: { id: string; orderNo: string }[] = [], failed: string[] = [];
    for (const { code } of plan) {
      const lines: CreateLine[] = [
        ...picked.filter((t) => t.dept === code).map((t) => ({ needKey: t.key, qty: Number(t.qty) })),
        ...allExtras.filter((x) => x.dept === code).map((x) => ({ pick: wipLine(x.pick), qty: Number(x.qty) })),
      ];
      const input = { dept: code, source, markSent, ...(dueDate ? { dueDate } : {}), lines };
      const body = JSON.stringify(input);
      if (!sent.current.has(body)) sent.current.set(body, crypto.randomUUID());
      const j = await createOrder({ ...input, requestId: sent.current.get(body)! });
      if (!j.success || !j.data?.id) {
        failed.push(`${deptLabel(code)}: ${j.success ? "every piece is already on another production order." : [j.error, ...(j.errors ?? []).map((e) => `Line ${e.line}: ${e.message}`)].filter(Boolean).join(" ")}`);
        continue;
      }
      sent.current.delete(body);
      done.push({ id: j.data.id, orderNo: j.data.orderNo ?? "" });
      setTyped((t) => Object.fromEntries(Object.entries(t).filter(([, v]) => v.dept !== code)));
      setExtras((p) => p.filter((x) => x.dept !== code));
    }
    setSaving(false);
    for (const p of TOUCHED) invalidateCachePrefix(p);
    if (done.length) toast.success(`${done.map((d) => d.orderNo).join(", ")} created.`);
    if (failed.length) { toast.error(failed.join(" ")); refresh(); return; }
    setCreated(done.length === 1 ? `/production/orders/${done[0].id}` : `/production/orders?new=${done.length}-${done[0].id}`);
  }

  const columns: Column<Row>[] = [
    { key: "wipCode", label: "WIP", width: "260px", sortable: true, render: (_v, r) => (
      <button type="button" className="text-left text-sm font-medium text-[#1F1D1B] hover:underline" aria-expanded={open === r.key} onClick={() => setOpen(open === r.key ? null : r.key)}>{r.wipCode}</button>
    ) },
    { key: "model", label: "Model", width: "90px", sortable: true },
    { key: "sizeLabel", label: "Size", width: "80px", sortable: true },
    { key: "fabricCode", label: "Fabric", width: "110px", sortable: true, defaultHidden: allowStock },
    { key: "needQty", label: "Orders need", width: "100px", align: "right", sortable: true },
    { key: "stockQty", label: "In stock", width: "85px", align: "right", sortable: true },
    { key: "onOrderQty", label: "On order", width: "85px", align: "right", sortable: true },
    { key: "toMakeQty", label: "To make", width: "85px", align: "right", sortable: true, render: (_v, r) => <b className={r.toMakeQty ? "text-[#9A3A2D]" : "text-[#4F7C3A]"}>{r.toMakeQty}</b> },
    { key: "firstDue", label: "First due", width: "100px", sortable: true, render: (_v, r) => dmy(r.firstDue) },
    ...(canCreate ? [{ key: "make", label: "Make now", width: "170px", render: (_v: unknown, r: Row) => {
      const t = typed[idOf(r.key)], n = whole(t?.qty ?? "") ?? 0, over = n - r.toMakeQty, bad = problem(t);
      return (
        <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <Input type="number" min="0" inputMode="numeric" aria-label={`Make ${r.wipCode}`} value={t?.qty ?? ""} disabled={saving} onChange={(e) => type(r, e.target.value)} className="h-7 w-20 px-2 text-xs" />
          {bad ? <span className="text-[11px] text-[#9A3A2D]">{bad}</span> : n > 0 && over > 0 ? <span className="text-[11px] text-[#6B5C32]">{over} to stock</span> : null}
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
            <CardTitle>{deptLabel(dept)}: {rows.reduce((n, r) => n + r.toMakeQty, 0)} to make</CardTitle>
            {canCreate && (
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-[#6B7280]">Finish by <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="h-8 w-36 text-xs" /></label>
                <Button variant="outline" size="sm" disabled={saving || !rows.some((r) => r.toMakeQty)} onClick={() => rows.filter((r) => r.toMakeQty).forEach((r) => type(r, String(r.toMakeQty)))}>Fill in all to make</Button>
                <Button variant="outline" size="sm" disabled={saving || wrong || !total} onClick={() => void submit(false)}>{plan.length > 1 ? `Create ${plan.length} orders` : "Create"}</Button>
                <Button size="sm" disabled={saving || wrong || !total} onClick={() => void submit(true)} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]">{saving ? "Creating…" : plan.length > 1 ? `Create ${plan.length} and mark sent (${total})` : `Create and mark sent (${total})`}</Button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-[#6B7280]">
            {allowStock ? "You can make more than the orders need. The rest goes to stock and the next order that fits uses it." : `${deptLabel(dept)} follows the order, so only pieces for orders can be made.`}
            {plan.length > 1 && <span className="ml-1">One order per department: {plan.map((d) => `${deptLabel(d.code)} ${d.pieces}`).join(", ")}.</span>}
            {toStock > 0 && <b className="ml-1 text-[#6B5C32]">{toStock} will go to stock.</b>}
          </p>
          {data?.error ? <p className="text-sm text-[#9A3A2D]">{data.error}</p> : loading && !rows.length ? <p className="text-xs text-[#6B7280]">Loading…</p> : <DataGrid columns={columns} data={rows} keyField="key" gridId="work-order-need" />}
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
