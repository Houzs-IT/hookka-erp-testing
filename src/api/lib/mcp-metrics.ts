// ---------------------------------------------------------------------------
// mcp-metrics.ts — the metric layer of the AI connector (Track M).
//
// Every figure a quick answer gives is a registered metric in mcp/metrics.json
// (definition, source, formula, grain, owner, freshness). callTool adds, to each
// quick answer, `as_of` and `metrics[]` ({metric, definition, source, as_of,
// stale}); metric_definition explains one; a number question that maps to no
// registered metric is answered "not defined in Hookka ERP" and logged as
// unanswered (note no-guide). Checked by tests/mcp-contract.test.mjs and the
// golden exam (tests/mcp-exam.test.mjs, mcp/golden/).
// ---------------------------------------------------------------------------
import registry from "../../../mcp/metrics.json" with { type: "json" };
import { NO_GUIDE_NOTE, scrubQuestion } from "./mcp-howto";
import { myToday } from "./mcp-quick";

/** How fresh a metric's data is: read live, or from the ledger's monthly figures (a month has none until finance closes it). */
export type Freshness = { kind: "live" | "books_posted"; how: string };

/** One entry of mcp/metrics.json. */
export type Metric = {
  id: string;
  label: string;
  definition_text: string;
  source: string;
  formula: string;
  grain: string;
  filters: string[];
  owner_role: string;
  freshness: Freshness;
  stale_after: string | null;
  version: number;
  aliases?: string[];
};

/** The system name used in "not defined in ..." answers. */
export const SYSTEM_NAME = "Hookka ERP";

/** Every registered metric. */
export const METRICS: readonly Metric[] = (registry as { metrics: Metric[] }).metrics;
const BY_ID = new Map(METRICS.map((m) => [m.id, m]));

/** A registered metric by id. */
export const metricById = (id: string): Metric | undefined => BY_ID.get(id);

/** Where a metric sits in a quick answer: dot path (a number picks an array item, [key=value] the item whose key equals value); a list = the first path that exists. */
export type Binding = { id: string; path: string | string[] };

/** data_gaps' gap keys and the metric each count is (so who fixes it). */
export const GAP_CHECKS: Readonly<Record<string, string>> = {
  productsWithoutBom: "hookka.data.products_without_bom",
  productsWithoutPrice: "hookka.data.products_without_price",
  bomsMissingNonFabricMaterials: "hookka.data.boms_missing_materials",
  productsWithoutCost: "hookka.data.products_without_cost",
  salesOrdersWithoutDeliveryDate: "hookka.data.sos_without_delivery_date",
  workersWithoutDepartment: "hookka.data.workers_without_department",
  suppliersWithoutBinding: "hookka.data.suppliers_without_binding",
};

/** Who fixes a data_gaps gap (the owner of its metric). */
export const gapOwner = (key: string): string => metricById(GAP_CHECKS[key] ?? "")?.owner_role ?? "ERP admin";

const FACTORY = [
  { id: "hookka.production.bedframe_units", path: "factory.bedframeUnits" },
  { id: "hookka.production.sofa_sets", path: "factory.sofaSets" },
  { id: "hookka.production.efficiency_pct", path: "factory.efficiencyPct" },
];

/** Each number tool and the registered metrics its answer carries. */
export const TOOL_METRICS: Record<string, Binding[]> = {
  sales_summary: [
    { id: "hookka.sales.orders_rm", path: "salesOrdersRm" },
    { id: "hookka.sales.delivered_rm", path: "deliveredRm" },
    { id: "hookka.sales.invoiced_rm", path: "invoicedRm" },
    { id: "hookka.sales.bedframe_units", path: "unitsSold.bedframeUnits" },
    { id: "hookka.sales.sofa_sets", path: "unitsSold.sofaSets" },
  ],
  production_summary: [{ id: "hookka.production.revenue_rm", path: "productionRevenueRm" }],
  order_backlog: [
    { id: "hookka.orders.in_production_rm", path: "inProductionRm" },
    { id: "hookka.orders.ready_to_ship_rm", path: "readyToShipRm" },
    { id: "hookka.orders.not_delivered_rm", path: "notYetDeliveredRm" },
  ],
  receivables_summary: [
    { id: "hookka.ar.total_rm", path: "totalOwedRm" },
    { id: "hookka.ar.over_90_rm", path: "byAgeRm.over90" },
    { id: "hookka.ar.shipped_not_invoiced", path: "shippedNotInvoiced.count" },
  ],
  material_shortages: [
    { id: "hookka.mrp.materials_short", path: "materialsShort" },
    { id: "hookka.mrp.orders_without_bom", path: "productionOrders.withoutBom" },
  ],
  inventory_summary: [
    { id: "hookka.stock.raw_active", path: "rawMaterials.active" },
    { id: "hookka.stock.raw_negative", path: "rawMaterials.negative" },
    { id: "hookka.stock.raw_below_minimum", path: "rawMaterials.belowMinimum" },
  ],
  purchasing_summary: [
    { id: "hookka.purchasing.open_orders", path: "openOrders" },
    { id: "hookka.purchasing.open_rm", path: "openRm" },
    { id: "hookka.purchasing.po_overdue", path: "overdue.count" },
    { id: "hookka.purchasing.po_overdue_rm", path: "overdue.rm" },
    { id: "hookka.purchasing.awaiting_receipt", path: "awaitingGrn.count" },
  ],
  payables_summary: [
    { id: "hookka.ap.total_rm", path: "totalOwedRm" },
    { id: "hookka.ap.past_due_rm", path: "pastDue.rm" },
    { id: "hookka.ap.due_next_7_days_rm", path: "dueNext7Days.rm" },
  ],
  so_overdue: [
    { id: "hookka.sales.so_overdue", path: "overdueOrders" },
    { id: "hookka.sales.so_overdue_rm", path: "overdueRm" },
  ],
  deliveries_due: [
    { id: "hookka.delivery.dos_due", path: "deliveryOrders.count" },
    { id: "hookka.delivery.sos_due", path: "salesOrdersDue.count" },
    { id: "hookka.delivery.dos_past_date", path: "deliveryOrders.pastDateNotDelivered" },
  ],
  production_late: [
    { id: "hookka.production.live_orders", path: "liveOrders" },
    { id: "hookka.production.late_orders", path: "lateOrders" },
  ],
  attendance_today: [
    { id: "hookka.hr.attendance_records", path: "attendanceRecords" },
    { id: "hookka.hr.on_leave_today", path: "onApprovedLeave.count" },
    { id: "hookka.hr.no_record_yet", path: "noAttendanceRecordYet.count" },
  ],
  daily_brief: [
    { id: "hookka.brief.items", path: "itemsNeedingAttention" },
    { id: "hookka.brief.so_overdue", path: "sections.salesOrdersOverdue.count" },
    { id: "hookka.brief.po_overdue", path: "sections.purchaseOrdersOverdue.count" },
    { id: "hookka.brief.leave_approvals", path: "sections.leaveApprovals.count" },
  ],
  po_overdue: [
    { id: "hookka.purchasing.po_overdue", path: "overdue.pos" },
    { id: "hookka.purchasing.po_overdue_rm", path: "overdue.valueRm" },
    { id: "hookka.purchasing.awaiting_receipt", path: "awaitingReceipt.pos" },
  ],
  supplier_lateness: [
    { id: "hookka.purchasing.pos_received", path: "receivedPosInWindow" },
    { id: "hookka.purchasing.late_deliveries", path: "lateDeliveries" },
    { id: "hookka.purchasing.on_time_pct", path: "onTimePct" },
  ],
  uninvoiced_deliveries: [
    { id: "hookka.ar.uninvoiced_dos", path: "count" },
    { id: "hookka.ar.uninvoiced_rm", path: "valueRm" },
  ],
  service_cases: [
    { id: "hookka.service.cases", path: "total" },
    { id: "hookka.service.open_cases", path: "open" },
  ],
  customer_overview: [
    { id: "hookka.customer.open_sos", path: "openSalesOrders.count" },
    { id: "hookka.customer.open_sos_rm", path: "openSalesOrders.valueRm" },
    { id: "hookka.customer.open_cases", path: "serviceCases.open" },
  ],
  stock_check: [{ id: "hookka.stock.item_stock", path: ["rawMaterials.0.onHand", "finishedGoods.0.available"] }],
  product_cost: [{ id: "hookka.costing.product_cost", path: "totalRm" }],
  production_output: FACTORY,
  worker_efficiency: [...FACTORY, { id: "hookka.production.workers_rated", path: "workersRated" }],
  raw_material_summary: [
    { id: "hookka.stock.raw_active", path: "stock.active" },
    { id: "hookka.mrp.short_for_production", path: "shortForProduction.count" },
    { id: "hookka.purchasing.price_changes", path: "priceChanges.count" },
  ],
  gross_profit: [
    { id: "hookka.gp.revenue_rm", path: "revenueRm" },
    { id: "hookka.gp.gross_profit_rm", path: "grossProfitRm" },
    { id: "hookka.gp.margin_pct", path: "marginPct" },
  ],
  production_lead_time: [
    { id: "hookka.production.orders_completed", path: "ordersCompleted" },
    { id: "hookka.production.median_lead_days", path: "medianDays" },
  ],
  company_report: [
    { id: "hookka.pnl.revenue_rm", path: "profitAndLoss.revenueRm" },
    { id: "hookka.pnl.gross_profit_rm", path: "profitAndLoss.grossProfitRm" },
    { id: "hookka.pnl.gross_margin_pct", path: "profitAndLoss.grossMarginPct" },
    { id: "hookka.pnl.net_profit_rm", path: "profitAndLoss.netProfitRm" },
    { id: "hookka.ar.total_rm", path: "receivablesNow.owedToUsRm" },
    { id: "hookka.ap.total_rm", path: "payablesNow.weOweRm" },
  ],
  data_gaps: Object.entries(GAP_CHECKS).map(([key, id]) => ({ id, path: `gaps.${key}.count` })),
  pending_approvals: [{ id: "hookka.approvals.waiting", path: "waiting" }],
};

/** The tools that answer with registered figures. */
export const NUMBER_TOOLS: ReadonlySet<string> = new Set(Object.keys(TOOL_METRICS));

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** The value at a binding path, or undefined. */
export function valueAt(body: unknown, path: string): unknown {
  let cur: unknown = body;
  for (const step of path.match(/\[[^\]]*\]|[^.]+/g) ?? []) {
    if (cur === undefined || cur === null) return undefined;
    const sel = /^\[(\w+)=(.*)\]$/.exec(step);
    if (sel) cur = Array.isArray(cur) ? cur.find((x) => isObj(x) && String(x[sel[1]]) === sel[2]) : undefined;
    else if (/^\d+$/.test(step)) cur = Array.isArray(cur) ? cur[Number(step)] : undefined;
    else cur = isObj(cur) ? cur[step] : undefined;
  }
  return cur;
}

const firstValue = (body: unknown, path: string | string[]): unknown => {
  for (const p of Array.isArray(path) ? path : [path]) {
    const v = valueAt(body, p);
    if (v !== undefined) return v;
  }
  return undefined;
};

/** Malaysia-time ISO timestamp, e.g. 2026-11-20T10:00:00+08:00. */
export function myIso(now: number): string {
  return `${new Date(now + 8 * 3_600_000).toISOString().slice(0, 19)}+08:00`;
}

const DAY = 86_400_000;
const monthEnd = (ym: string): string => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** "15d" -> 15; the default grace when a books_posted metric gives none. */
export const staleDays = (s: string | null): number => Number(/^(\d+)d$/.exec(s ?? "")?.[1] ?? 15);

/** The months whose stale_after grace has run out: ended more than the grace before today. */
export function monthsPastGrace(months: readonly string[], staleAfter: string | null, today: string): string[] {
  const grace = staleDays(staleAfter);
  return months.filter((m) => Date.parse(`${monthEnd(m)}T00:00:00Z`) + grace * DAY < Date.parse(`${today}T00:00:00Z`));
}

/** Books freshness from a company_report answer: stale when a month past its grace has no ledger figures. */
export function booksFreshness(body: unknown, metric: Metric, today: string): { stale: boolean; why?: string } {
  const b = isObj(body) ? body : {};
  const missing = Array.isArray(b.monthsWithoutFigures) ? b.monthsWithoutFigures.map(String) : [];
  const due = monthsPastGrace(missing, metric.stale_after, today);
  if (!due.length) return { stale: false };
  return { stale: true, why: `No ledger figures yet for ${due.join(", ")}, more than ${staleDays(metric.stale_after)} days after month end.` };
}

/** One figure in an answer: the metric id, its value, when it was read and whether it may be behind. The definition is metric_definition's job (keeps answers small). */
export type MetricValue = { metric: string; value: unknown; as_of: string; stale: boolean };

/** One figure with its metric id, as_of and stale flag (+ why, when stale). */
export function withMetric(id: string, value: unknown, ctx: { now: number; body?: unknown }): MetricValue & { why?: string } {
  const m = metricById(id);
  if (!m) throw new Error(`metric ${id} is not in mcp/metrics.json`);
  const base = { metric: m.id, value, as_of: myIso(ctx.now) };
  if (m.freshness.kind === "books_posted") {
    const f = booksFreshness(ctx.body, m, myToday(new Date(ctx.now)));
    return { ...base, stale: f.stale, ...(f.why ? { why: f.why } : {}) };
  }
  return { ...base, stale: false };
}

/** Metrics that are money (or a ratio of money): left out of metrics[] whenever the ERP hid any money field from the person, because a summary then shows a masked amount as 0. */
export const isMoneyMetric = (id: string): boolean => /_rm$|margin_pct$|^hookka\.costing\./.test(id);

/** A quick answer with as_of and metrics[] ({metric, value, as_of, stale}); staleWhy once when any is stale. A binding whose path is absent (a part the person may not read, a field hidden from them) is left out, and so is every money metric when hidden lists a money family (price / cost / salary). */
export function attachMetrics(tool: string, body: Obj, now: number, hidden: readonly string[] = []): Obj {
  const binds = TOOL_METRICS[tool] ?? [];
  const moneyHidden = hidden.length > 0 || Array.isArray(body.hiddenFields) || typeof body.moneyHidden === "string";
  const whys = new Set<string>();
  const metrics: MetricValue[] = binds.flatMap((b) => {
    if (moneyHidden && isMoneyMetric(b.id)) return [];
    const v = firstValue(body, b.path);
    if (v === undefined || typeof v === "string" || isObj(v) || Array.isArray(v)) return [];
    const { why, ...entry } = withMetric(b.id, v, { now, body });
    if (why) whys.add(why);
    return [entry];
  });
  return { ...body, as_of: myIso(now), metrics, ...(whys.size ? { staleWhy: [...whys].join(" ") } : {}) };
}

type TextResult = { content: ({ type: string; text?: string } & Obj)[]; isError?: boolean };

const HEAD = /^(Fields hidden for this person: .*\.\n)/;

/** callTool's step for a fresh quick answer of a number tool: parse its JSON text (after an optional "Fields hidden" line) and add as_of / metrics. Errors, other tools and non-JSON text are untouched. */
export function withMetricsResult<T extends TextResult>(name: string, result: T, now: number): T {
  if (!NUMBER_TOOLS.has(name) || result.isError || result.content.length !== 1) return result;
  const first = result.content[0];
  if (first.type !== "text" || typeof first.text !== "string") return result;
  const head = HEAD.exec(first.text)?.[1] ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text.slice(head.length));
  } catch {
    return result;
  }
  if (!isObj(parsed)) return result;
  const hidden = head ? head.replace(/^Fields hidden for this person: /, "").replace(/\.\n$/, "").split(", ").filter(Boolean) : [];
  return { ...result, content: [{ ...first, text: head + JSON.stringify(attachMetrics(name, parsed, now, hidden)) }] };
}

const STOP = new Set([
  "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "is", "are", "was", "were", "be", "how", "many", "much", "what", "whats",
  "which", "who", "our", "we", "us", "my", "me", "i", "do", "does", "did", "have", "has", "this", "that", "last", "next", "month", "year",
  "week", "quarter", "today", "now", "number", "count", "rm", "by", "per", "all", "company", "erp", "hookka", "figure",
  "figures", "show", "give", "tell", "with", "from", "at", "it", "so", "far", "there", "currently", "right", "please", "can", "you",
]);
const terms = (s: string): string[] => [...new Set(s.toLowerCase().replace(/[^a-z0-9%& ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)))];
const stem = (w: string) => w.replace(/(ies|es|s)$/, "");

/** Capitalised words that are ERP vocabulary, not a name. */
const VOCAB = new Set(["SO", "SOS", "DO", "DOS", "PO", "POS", "GRN", "AR", "AP", "GP", "RM", "KPI", "MRP", "BOM", "HR", "ERP", "AI", "OT", "PNL", "P&L", "YTD", "MTD", "QTD", "Q1", "Q2", "Q3", "Q4", "HOOKKA"]);
const DOC_NO = /\b[A-Z]{2,5}-?\d{3,}[\w/-]*/i;
const ZH_DETAIL = /(部门|司机|客户|供应商|工人|员工|这张|这个单|单号|发票号)/;
const KPI_WORD = /\b(revenue|sales|turnover|profit|gp|margin|owed?|receivables?|payables?|debtors?|creditors?|on[- ]?time|efficiency|kpi|satisfaction|score|rate|percentage|average|growth|cash|ebitda|nps|churn|conversion|total)\b|%|营业额|营收|销售额|毛利|利润|应收|应付|准时率|效率|满意度|周转/i;

/** Whether a question names one document, customer, person, supplier, worker or department (a detail / scoped question, answered with erp_get), or asks for a company-level KPI. */
export function questionScope(question: string): "detail" | "kpi" | "other" {
  const q = question.trim();
  if (DOC_NO.test(q) || ZH_DETAIL.test(q)) return "detail";
  const words = q.match(/[A-Za-z][A-Za-z&]*/g) ?? [];
  const startsWithWord = /^[A-Za-z]/.test(q);
  // A capitalised word that is not ERP vocabulary is a name; the question's first word only when it is not an ordinary word ("What", "Revenue").
  const ordinary = (w: string) => STOP.has(w.toLowerCase()) || OPENERS.has(w.toLowerCase()) || metricWords().has(stem(w.toLowerCase()));
  const named = words.some((w, i) => /^[A-Z]/.test(w) && !VOCAB.has(w.toUpperCase()) && !(i === 0 && startsWithWord && ordinary(w)));
  if (named) return "detail";
  return KPI_WORD.test(q) ? "kpi" : "other";
}

const OPENERS = new Set(["when", "where", "why", "list", "compare", "total", "average", "gross", "net", "overall", "current", "latest"]);
let metricWordsMemo: Set<string> | null = null;
const metricWords = (): Set<string> => (metricWordsMemo ??= new Set(METRICS.flatMap((m) => terms(`${m.label} ${(m.aliases ?? []).join(" ")}`).map(stem))));

/** Registered metrics a question names, best first. Strict: EVERY meaningful word of the question must be one of the metric's words (label, id, aliases), so a scoped or detail question never borrows a company metric; no match beats a wrong match. null = no meaningful (latin) words. */
/** Chinese KPI words, as the registry's English words (longest first). */
const ZH_TERMS: [RegExp, string][] = [
  [/毛利率/g, " gross margin "],
  [/毛利/g, " gross profit "],
  [/净利润?|利润/g, " net profit "],
  [/营业额|营收|销售额/g, " sales "],
  [/应收(账款|帐款)?/g, " receivables "],
  [/应付(账款|帐款)?/g, " payables "],
  [/准时率/g, " on time "],
  [/效率/g, " efficiency "],
];

export function matchMetrics(question: string): Metric[] | null {
  const q = terms(ZH_TERMS.reduce((t, [re, en]) => t.replace(re, en), question)).map(stem);
  if (!q.length) return null;
  const stems = (t: string) => new Set(terms(t).map(stem));
  const same = (a: Set<string>, b: string[]) => a.size === b.length && b.every((w) => a.has(w));
  return METRICS.map((m) => {
    const all = new Set([...stems(`${m.label} ${m.id.replace(/[._]/g, " ")}`), ...(m.aliases ?? []).flatMap((a) => [...stems(a)])]);
    const label = stems(m.label);
    const covered = q.every((w) => all.has(w));
    const alias = (m.aliases ?? []).some((a) => same(stems(a), q));
    const labelShare = label.size ? q.filter((w) => label.has(w)).length / label.size : 0;
    return { m, ok: covered && (alias || labelShare >= 0.5), alias, labelShare };
  })
    .filter((x) => x.ok)
    .sort((a, b) => Number(b.alias) - Number(a.alias) || b.labelShare - a.labelShare)
    .slice(0, 3)
    .map((x) => x.m);
}

/** The tools whose answers carry a metric. */
export const toolsFor = (id: string): string[] => Object.entries(TOOL_METRICS).filter(([, bs]) => bs.some((b) => b.id === id)).map(([t]) => t);

/** The answer for a number question with no registered metric. */
export const NOT_DEFINED = `not defined in ${SYSTEM_NAME}`;

/** The metric_definition tool. */
export const METRIC_DEFINITION_TOOL = {
  name: "metric_definition",
  title: "What a figure means",
  description: `The Hookka ERP metric registry: what each figure the quick answers give means (definition, source, formula, grain, data owner, freshness). No arguments = the list; id = one metric; question = which metric answers a company-level KPI question. A company KPI with no registered metric gets "${NOT_DEFINED}" (logged for IT); a question about one document, customer, person, supplier, worker or department, or a count or detail, is sent back to erp_get. Read-only.`,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "A metric id, e.g. hookka.sales.orders_rm" },
      question: { type: "string", description: "The person's number question, to find the metric that answers it" },
    },
    additionalProperties: false,
  },
};

const full = (m: Metric) => ({ ...m, tools: toolsFor(m.id) });

const DETAIL_NEXT =
  "No registered company metric is asked for here: this is about one document, customer, person, supplier, worker or department, or a count or detail. Do NOT answer \"not defined\": answer it from the ERP's own data with list_endpoints -> erp_get (search / fetch for one document) and say how you computed it.";

/** metric_definition's answer, the log note (no-guide = a company KPI with no registered metric) and the logged target. */
export function metricDefinitionAnswer(args: Record<string, unknown>): { body: Obj; note: string; target: string } {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const question = typeof args.question === "string" ? args.question.trim().slice(0, 300) : "";
  if (id) {
    const m = metricById(id);
    if (m) return { body: { system: SYSTEM_NAME, metric: full(m) }, note: "", target: `metric:${id}` };
    return { body: { system: SYSTEM_NAME, matched: false, answer: `"${id.slice(0, 60)}" is ${NOT_DEFINED}.`, known: METRICS.map((x) => x.id) }, note: NO_GUIDE_NOTE, target: `metric:${scrubQuestion(id)}` };
  }
  if (question) {
    const scope = questionScope(question);
    if (scope === "detail") return { body: { system: SYSTEM_NAME, matched: false, scope, next: DETAIL_NEXT }, note: "", target: `metric?${scrubQuestion(question)}` };
    const hits = matchMetrics(question) ?? [];
    if (hits.length) return { body: { system: SYSTEM_NAME, matched: true, metrics: hits.map(full) }, note: "", target: `metric?${scrubQuestion(question)}` };
    if (scope === "kpi") {
      return {
        body: {
          system: SYSTEM_NAME,
          matched: false,
          scope,
          answer: `That company figure is ${NOT_DEFINED}. Say so to the person; do not work it out from other numbers. The question was logged for IT.`,
          known: METRICS.map((x) => ({ id: x.id, label: x.label })),
        },
        note: NO_GUIDE_NOTE,
        target: scrubQuestion(question),
      };
    }
    return { body: { system: SYSTEM_NAME, matched: false, scope, next: DETAIL_NEXT }, note: "", target: `metric?${scrubQuestion(question)}` };
  }
  return {
    body: {
      system: SYSTEM_NAME,
      count: METRICS.length,
      metrics: METRICS.map((m) => ({ id: m.id, label: m.label, owner_role: m.owner_role, tools: toolsFor(m.id) })),
      how: "Pass id for one metric's definition, source, formula, grain, owner and freshness.",
    },
    note: "",
    target: "metric:list",
  };
}

/** The server-instructions rule for numbers (company KPIs only; detail questions keep the erp_get path). */
export const METRIC_RULE = `COMPANY NUMBERS: a company-level KPI or aggregate (revenue / sales, GP and margin, AR or AP totals, on-time %, efficiency and the like) comes from a quick answer; its metrics[] names the registered metric (metric, value, as_of, stale) and metric_definition {id} gives the definition, source and owner. When stale is true, say the figure may be behind and why (staleWhy). If a company KPI maps to no registered metric, call metric_definition {question}; when it answers matched: false with "${NOT_DEFINED}", tell the person exactly that and never derive the KPI yourself. This rule does NOT cover questions about one document, customer, person, supplier, worker or department, or a count or detail ("how many SOs did customer X place", "the total of invoice INV-…", "how many days of leave did Ahmad take"): answer those with list_endpoints -> erp_get as above and say how you computed it.`;

/** The metrics whose data can go stale (not read live). */
export const FRESHNESS_CHECKED = METRICS.filter((m) => m.freshness.kind !== "live");

/** The month data_gaps checks the ledger for: last month. */
export function booksCheckMonth(today: string): string {
  const i = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 2;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

/** data_gaps' stale checks: does last month have ledger figures, once its grace is over. dashboard = GET /api/accounting/dashboard for last month, or why it could not be read. */
export function staleChecks(dashboard: { value: unknown } | { unavailable: string }, today: string) {
  const month = booksCheckMonth(today);
  return [...new Set(FRESHNESS_CHECKED.map((m) => m.freshness.kind))].map((kind) => {
    const ms = FRESHNESS_CHECKED.filter((m) => m.freshness.kind === kind);
    const head = { check: kind, metrics: ms.map((m) => m.id), how: ms[0].freshness.how, owner_role: ms[0].owner_role, stale_after: ms[0].stale_after, month };
    if ("unavailable" in dashboard) return { ...head, stale: null, unavailable: dashboard.unavailable };
    const d = isObj(dashboard.value) ? dashboard.value : {};
    const rows = Array.isArray((isObj(d.data) ? d.data : d).rows) ? ((isObj(d.data) ? d.data : d).rows as unknown[]) : [];
    const row = rows.find((r) => isObj(r) && String(r.key) === month && isObj(r.actual)) as Obj | undefined;
    const posted = !!row;
    const due = monthsPastGrace([month], ms[0].stale_after, today).length > 0;
    return { ...head, posted, stale: due && !posted, ...(due && !posted ? { why: `No ledger figures for ${month}, more than ${staleDays(ms[0].stale_after)} days after month end.` } : {}) };
  });
}

/** data_gaps' answer with each gap's owner_role, plus the stale checks when the ledger was read. */
export function withGapOwners<T extends { gaps: Record<string, object> }>(summary: T, stale?: ReturnType<typeof staleChecks>): T & { staleData?: ReturnType<typeof staleChecks> } {
  const gaps = Object.fromEntries(Object.entries(summary.gaps).map(([k, g]) => [k, { ...g, owner_role: gapOwner(k) }]));
  return { ...summary, gaps, ...(stale ? { staleData: stale } : {}) };
}
