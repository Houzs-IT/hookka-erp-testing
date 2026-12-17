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
import { maskHiddenMoney } from "./mcp-masked-money";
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

/** callTool's step for a fresh quick answer of a number tool: parse its JSON text (after an optional "Fields hidden" line), mask the money hidden from the person (maskHiddenMoney) and add as_of / metrics. Errors, other tools and non-JSON text are untouched. */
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
  // A money field hidden from this person never prints as 0 (or a partial total): it says "hidden (no access)".
  const { value } = maskHiddenMoney(parsed, hidden);
  return { ...result, content: [{ ...first, text: head + JSON.stringify(attachMetrics(name, value, now, hidden)) }] };
}

const STOP = new Set([
  "a", "an", "the", "of", "in", "on", "and", "or", "is", "are", "was", "were", "be", "how", "many", "much", "what", "whats", "which",
  "who", "we", "us", "my", "me", "i", "do", "does", "did", "have", "has", "number", "count", "by", "per", "all", "erp", "hookka",
  "figure", "figures", "show", "give", "tell", "with", "at", "it", "so", "far", "there", "currently", "right", "please", "can", "you",
  "now", "this", "that", "for", "to", "from", "what's", "get", "see", "current", "latest",
]);
const ERP_PLURAL: Record<string, string> = { sos: "so", dos: "do", pos: "po", grns: "grn", boms: "bom" };
const stem = (w: string) => ERP_PLURAL[w] ?? (!/^[a-z]{4,}$/.test(w) ? w : w.endsWith("ies") ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
/** Latin words (digits kept, "%" split off), lower-cased and stemmed. */
const tokens = (s: string): string[] =>
  (s.replace(/['’]s\b/g, "").match(/[A-Za-z][A-Za-z0-9&%]*|\d+%?|%/g) ?? []).flatMap((t) => {
    const w = t.toLowerCase();
    return w.length > 1 && w.endsWith("%") ? [w.slice(0, -1), "%"] : [w];
  });
/** The meaningful words: stop words out (before stemming), the rest stemmed. */
const terms = (s: string): string[] => [...new Set(tokens(s).filter((w) => !STOP.has(w)).map(stem))];

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** Time and scope words: allowed in a KPI question, ignored when matching. */
const FILLER = new Set([
  ...MONTHS, ...MONTHS.map((m) => m.slice(0, 3)), "sept", "q1", "q2", "q3", "q4", "h1", "h2", "ytd", "mtd", "qtd", "fy",
  "month", "year", "week", "quarter", "today", "yesterday", "daily", "monthly", "yearly", "annual", "last", "next", "previous", "so",
  "total", "our", "company", "factory", "overall", "p&l", "pnl", "figure", "amount", "rm", "ringgit", "percent", "percentage",
  "what", "were", "will", "be", "than", "vs", "versus", "compared", "change", "trend", "since", "until", "till", "far",
  "up", "been", "had", "ever", "morning", "afternoon", "big", "anything",
].map(stem));
/** KPI words beyond the registry's own (a question made only of these and registry words is a company KPI question). */
const KPI_EXTRA = new Set([
  "accounts", "account", "ebitda", "turnover", "rate", "ratio", "receivable", "receivables", "payable", "payables", "debtor", "creditor",
  "revenue", "sale", "sales", "profit", "gross", "net", "margin", "gp", "np", "owe", "owed", "owing", "cash", "flow", "kpi", "growth",
  "average", "avg", "satisfaction", "score", "nps", "churn", "conversion", "efficiency", "productivity", "utilisation", "utilization",
  "headcount", "staff", "attrition", "inventory", "stock", "days", "dso", "dpo", "on", "time", "ontime", "late", "lateness", "cost",
  "costs", "expense", "expenses", "income", "balance", "sheet", "equity", "asset", "assets", "liability", "liabilities", "budget", "forecast",
  "ebit", "operating", "roi", "roe", "roa", "bank", "actual", "worth", "employee", "employees",
].map(stem));
/** ERP words that look like names but are vocabulary. */
const ERP_WORDS = new Set(["so", "sos", "do", "dos", "po", "pos", "grn", "ar", "ap", "gp", "bom", "mrp", "hr", "ot", "kpi", "ytd", "mtd", "qtd"]);

/** Product words: a question naming a product is a detail question (erp_get), even where a metric id mentions the product. */
const PRODUCT_WORDS = new Set(["sofa", "bedframe", "bed", "mattress", "accessory", "fabric", "foam", "wood", "divan", "headboard", "pillow"].map(stem));
/** KPIs Hookka does not register: a KPI question naming one of these is answered "not defined". */
const NOT_REGISTERED = /\b(ebitda|ebit|cash ?flow|cash|satisfaction|nps|churn|conversion|attrition|liquidity|headcount|budget|forecast|roe|roi|roa|dso|dpo)\b|\b(staff|employee|inventory|stock) turnover\b|\b(current|quick) ratio\b|\b(stock|inventory) value\b|\bvalue of (stock|inventory)\b|\boperating (profit|income)\b|\bcash in (the )?bank\b|\bbank balance\b|\b(how many|number of) (employees|staff|workers|people) (do|does) (we|the company|our company|hookka) have\b|\btotal (number of )?(employees|staff|workers)\b|^\s*(the )?number of (employees|staff|workers)\s*\??\s*$|\b(inventory|stock) worth\b/i;

let vocabMemo: Set<string> | null = null;
/** Every word a company-KPI question may use: the registry's words, KPI words, time / scope words, ERP words. */
const vocab = (): Set<string> =>
  (vocabMemo ??= new Set([
    ...METRICS.flatMap((m) => terms(`${m.label} ${m.id.replace(/[._]/g, " ")} ${(m.aliases ?? []).join(" ")}`)),
    ...KPI_EXTRA, ...FILLER, ...ERP_WORDS,
  ].filter((w) => !PRODUCT_WORDS.has(w))));

const DOC_NO = /\b[A-Z]{2,5}-?\d{3,}[\w/-]*/i;
/** Chinese KPI phrases, as the registry's English words (the more specific phrase first). A phrase that names one customer, supplier or worker keeps that word, so it stays a detail question. */
const ZH_TERMS: [RegExp, string][] = [
  [/供应商的?准时(交货)?率|供应商准时交货/g, " supplier on time rate "],
  [/供应商的?价格变动|供应商涨价|采购价格变动|价格变动/g, " supplier price changes "],
  [/供应商(迟交|延迟交货|晚交货|交货延迟|迟到)/g, " late supplier deliveries "],
  [/客户(一共|总共)?欠(我们)?的?|客户欠款/g, " receivables "],
  [/我们欠供应商的?|欠供应商的?/g, " payables "],
  [/(逾期|过期)的?应付(账款|帐款)?|应付(账款|帐款)?(逾期|过期)/g, " overdue payables "],
  [/(7|七)天内(到期)?的?应付(账款|帐款)?|应付(账款|帐款)?(7|七)天内到期/g, " payables due next 7 days "],
  [/(超过|超出)?(90|九十)天(以上)?的?应收(账款|帐款)?|应收(账款|帐款)?(超过|超出)?(90|九十)天(以上)?/g, " receivables over 90 days "],
  [/已?(送货|交货)但?还?(没|未)开发?票/g, " delivered not invoiced "],
  [/已?出货但?还?(没|未)开发?票/g, " shipped not invoiced "],
  [/(没|未)开发?票/g, " uninvoiced "],
  [/开了?(多少)?张?发票|已?开票/g, " invoiced "],
  [/(逾期|过期)的?采购订?单|采购订?单(逾期|过期)/g, " overdue purchase orders "],
  [/(逾期|过期)的?销售订?单|(逾期|过期)的?订单|销售订?单(逾期|过期)/g, " overdue sales orders "],
  [/(未完成|未结|未关闭)的?采购订?单/g, " open purchase orders "],
  [/(等待|等|待)收货的?采购订?单|采购订?单(等待|待)收货/g, " pos awaiting receipt "],
  [/已收货的?采购订?单/g, " pos received "],
  [/采购订?单/g, " purchase orders "],
  [/(过期|逾期)还?(没|未)送的?送货单|送货单(过期|逾期)/g, " overdue delivery orders "],
  [/要送的?送货单|待送的?送货单|到期的?送货单/g, " delivery orders due "],
  [/送货单|交货单/g, " delivery orders "],
  [/(准备|可以|待)出货的?订单/g, " ready to ship orders "],
  [/还?(没|未)(交货|送货|出货)的?订单/g, " undelivered orders "],
  [/(生产中|在生产)的?订单/g, " orders in production "],
  [/(进行中|在做|未完成)的?生产订?单/g, " live production orders "],
  [/(延误|延迟|落后|逾期)的?生产订?单|生产订?单?(延误|延迟|落后)/g, " late production orders "],
  [/完成了?(多少)?张?生产订?单|已完成的?生产订?单/g, " completed production orders "],
  [/没有?BOM的?生产订?单/gi, " production orders without bom "],
  [/没有?BOM的?产品/gi, " products without bom "],
  [/没有?(售价|价格|卖价)的?产品/g, " products without price "],
  [/没有?成本的?产品/g, " products without cost "],
  [/没有?交货日期的?销售订?单/g, " sos without delivery date "],
  [/没有?部门的?(工人|员工)/g, " workers without department "],
  [/生产订?单/g, " production orders "],
  [/生产周期|生产时间|生产交期/g, " production lead time "],
  [/生产产值|产值/g, " production value "],
  [/(工厂|生产)?效率/g, " efficiency "],
  [/生产了?(多少)?[张个件]?床架|床架产量/g, " bedframes produced "],
  [/生产了?(多少)?[套张个]?沙发|沙发产量/g, " sofas produced "],
  [/卖了?(多少)?[张个件]?床架|床架(销量|卖了多少)/g, " bedframes sold "],
  [/卖了?(多少)?[套张个]?沙发|沙发(销量|卖了多少)/g, " sofas sold "],
  [/生产了多少|产量|完成了多少/g, " units produced "],
  [/出了?(多少)?货|出货|发货/g, " shipped "],
  [/送了?(多少)?货|交了?(多少)?货|送货|交货|已?交付/g, " delivered "],
  [/卖了|卖出|卖/g, " sold "],
  [/毛利率/g, " gross margin "],
  [/毛利/g, " gross profit "],
  [/净利润?|利润/g, " net profit "],
  [/营业额|营收|销售额|销售/g, " sales "],
  [/应收(账款|帐款)?/g, " receivables "],
  [/应付(账款|帐款)?/g, " payables "],
  [/准时率/g, " on time rate "],
  [/缺料|物料短缺|材料短缺|缺少物料/g, " material shortages "],
  [/负库存/g, " negative stock "],
  [/(低于|少于)最低库存|库存不足|低库存|库存低于最低/g, " below minimum stock "],
  [/原材料|原料/g, " raw materials "],
  [/还?(没|未)打卡/g, " not clocked in "],
  [/出勤|考勤|打卡/g, " attendance "],
  [/待审批的?请假|请假审批|请假待批/g, " pending leave "],
  [/请假|休假/g, " on leave "],
  [/待我?审批|等我审批|待批/g, " pending approvals "],
  [/(未结|未完成|未处理)的?(售后(案件)?|投诉)/g, " open service cases "],
  [/售后(案件)?|投诉|服务案件/g, " service cases "],
  [/需要关注的?事项|待处理事项/g, " items needing attention "],
  [/库存/g, " stock "],
];
/** English verb forms, as the registry's words: "how much did we sell" is the sales figure, "how many units did production finish" the units produced. */
const EN_TERMS: [RegExp, string][] = [
  [/\b(recievables?|receivabels?|recivables?)\b/gi, " receivables "],
  [/\b(payabels?|payble?s?)\b/gi, " payables "],
  [/\b(revenu|reveune|revenew|revnue)\b/gi, " revenue "],
  [/\b(proft|porfit|profti)\b/gi, " profit "],
  [/\b(inovice[ds]?|invocie[ds]?)\b/gi, " invoiced "],
  [/\b(efficency|effeciency|efficiancy)\b/gi, " efficiency "],
  [/\b(attendence|attendanse)\b/gi, " attendance "],
  [/\b(materails|meterials)\b/gi, " materials "],
  [/\b(deliverys|delivries)\b/gi, " deliveries "],
  [/\b(has|have|had|is|are)n['’]?t\b/gi, " not "],
  [/\b(profit|profits|loss|losses)\b(.*?)\b(make|made|earn|earned|making|earning)\b/gi, " $1$2 "],
  [/\b(make|made|earn|earned|making|earning)\b(.*?)\b(profit|profits)\b/gi, " $2 $3 "],
  [/\bhow much (money )?(did|do|have) we (make|made|earn|earned)\b/gi, " profit "],
  [/\bmoney\b/gi, " "],
  [/\b(with|have|has|had) no\b|\b(are |is )?missing( a| an)?\b|\blacking( a| an)?\b/gi, " without "],
  [/\brev\b/gi, " revenue "],
  [/\b(bill|billed)\b/gi, " invoiced "],
  [/\bshipments?\b/gi, " shipped "],
  [/\befficient\b/gi, " efficiency "],
  [/\breliable\b/gi, " reliability "],
  [/\bcomplete\b/gi, " completed "],
  [/\bhow long (does|do|did) (it|production|an order|a production order) take\b/gi, " production lead time "],
  [/\bp\s?&\s?l\b|\bpnl\b/gi, " profit and loss "],
  [/\b(are we|we are|we're|we) owed\b|\bowed to us\b/gi, " receivables "],
  [/\bowes? us\b/gi, " receivables "],
  [/\bwe owe\b/gi, " payables "],
  [/\bemployees?\b/gi, " staff "],
  [/\b(sell|sells|selling)\b/gi, " sold "],
  [/\b(deliver|delivers|delivering)\b/gi, " delivered "],
  [/\b(shipped|shipping)\b|(?<!\bto )\bships?\b/gi, " shipped "],
  [/\b(owed|owing) to us\b/gi, " receivables "],
  [/\b(produce|produces|producing|make|makes|made|manufacture|manufactures|manufactured|finish|finishes|finished)\b/gi, " produced "],
];
/** A question in the registry's words: Chinese phrases and English verb forms rewritten. */
const asRegistryWords = (question: string): string => [...ZH_TERMS, ...EN_TERMS].reduce((t, [re, en]) => t.replace(re, en), question);
/** Chinese words that only set the time or ask the question. */
const ZH_FILLER = /多少钱|金额|钱|(多少|几)[张单个件套位笔人天次]?|这个月|本月|上个月|上月|下个月|今年|去年|本季度?|这季度?|上季度?|今天|昨天|本周|这周|上周|我们|公司|一共|总共|目前|现在|请问|是多少|是|的|了|还|但|吗|呢|有|总|人|月|年|季度|[，。？?！!、\s]/g;
const ZH_DETAIL = /(部门|司机|客户|供应商|工人|员工|这张|单号|发票号|这个人)/;
const PERSON_WORDS = new Set(["customer", "supplier", "driver", "worker", "staff", "employee", "salesman", "salesperson", "agent", "for", "to", "from"]);

/** Whether a question is a company-level KPI question (every content word is KPI vocabulary), or a detail / scoped one (a document, a named customer / supplier / driver / worker / person, a department, or any word that is not KPI vocabulary — probably a name). Default: detail. */
export function questionScope(question: string): "kpi" | "detail" {
  const zh = asRegistryWords(question);
  if (DOC_NO.test(question) || ZH_DETAIL.test(zh)) return "detail";
  if (/[\u3400-\u9fff]/.test(zh.replace(ZH_FILLER, ""))) return "detail";
  const all = tokens(zh);
  const v = vocab();
  const known = (w: string) => STOP.has(w) || v.has(stem(w)) || /^\d+$/.test(w);
  for (let i = 0; i < all.length - 1; i++) if (PERSON_WORDS.has(all[i]) && !known(all[i + 1])) return "detail";
  const content = all.filter((w) => !STOP.has(w));
  if (!content.length) return "detail";
  const inAlias = productAliasWords(new Set(terms(zh)));
  return content.every((w) => known(w) || inAlias.has(stem(w))) ? "kpi" : "detail";
}

/** A product word is KPI vocabulary only inside a metric's own alias that the question contains whole ("sofas sold this month"). */
function productAliasWords(qs: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const m of METRICS)
    for (const a of m.aliases ?? []) {
      const t = terms(a);
      if (t.some((w) => PRODUCT_WORDS.has(w)) && t.every((w) => qs.has(w))) t.forEach((w) => out.add(w));
    }
  return out;
}

const GENERIC = new Set(["%", "rm", "pct"]);

export type Unit = "count" | "money" | "percent";
/** A metric's unit: RM (label "(RM)", id _rm, product cost), % (label "(%)", id _pct), else a count. */
export const unitOf = (m: Metric): Unit =>
  /\(RM\)/.test(m.label) || /_rm$/.test(m.id) || m.id.startsWith("hookka.costing.") ? "money" : /\(%\)/.test(m.label) || /_pct$/.test(m.id) ? "percent" : "count";
/** The units a question asks for, read before any word is dropped: how many / number / count; RM / value / amount; % / margin / rate / ratio. Empty = no unit asked. */
export function questionUnits(question: string): Set<Unit> {
  const u = new Set<Unit>();
  if (/\bhow many\b|\bnumber of\b|\bno\. of\b|\bcount\b|(多少|几)[个张单位间次件套人]/i.test(question)) u.add("count");
  if (/\brm\b|\bringgit\b|\bvalue\b|\bamount\b|金额|多少钱|的钱/i.test(question)) u.add("money");
  if (/%|\bpct\b|\bpercent(age)?\b|\bmargins?\b|\brates?\b|\bratios?\b|率/i.test(question)) u.add("percent");
  return u;
}
/** Unit words: they set the unit (questionUnits), not which figure. */
const UNIT_WORDS: Record<Unit, Set<string>> = { count: new Set(["count", "number"]), money: new Set(["value", "amount", "rm", "ringgit"]), percent: new Set(["pct", "percent", "percentage"]) }; // "%" stays a word: "gp %" and "gross margin %" are aliases

/** Registered metrics a KPI question names, best first (at most 3). Token overlap: every meaningful word of the question (time / scope words aside) must be one of the metric's own words, and the question must contain one of its aliases or all of its label's words; the most words matched wins. No match beats a wrong match. null = nothing to match on. */
export function matchMetrics(question: string): Metric[] | null {
  const zh = asRegistryWords(question);
  const anyMetric = vocabMetricOnly();
  const units = questionUnits(question);
  // Two units at once ("GP margin RM", "margin amount") is no one figure: erp_get.
  if (units.size > 1) return [];
  // The asked unit's own words say which unit, not which figure: drop them from the question and from the metric's anchors.
  const unitWords = new Set([...units].flatMap((u) => [...UNIT_WORDS[u]]));
  const q = [...new Set(terms(zh).filter((w) => !FILLER.has(w) && !unitWords.has(w) && !(/^\d+$/.test(w) && !anyMetric.has(w))))];
  if (!q.length) return null;
  const qs = new Set(q);
  const set = (t: string) => terms(t).filter((w) => !GENERIC.has(w) && !FILLER.has(w));
  return METRICS.filter((m) => !units.size || units.has(unitOf(m))) // a metric in another unit is never the answer
    .map((m) => {
      const own = new Set([...set(`${m.label} ${m.id.replace(/[._]/g, " ")}`), ...(m.aliases ?? []).flatMap((a) => terms(a)), ...(/%|pct/.test(m.label + m.id) ? ["%"] : [])]);
      const anchors = [set(m.label), ...(m.aliases ?? []).map((a) => terms(a).filter((w) => !FILLER.has(w)))]
        .map((a) => a.filter((w) => !unitWords.has(w)))
        .filter((a) => a.length && a.every((w) => qs.has(w)));
      const best = Math.max(0, ...anchors.map((a) => a.length));
      return { m, ok: q.every((w) => own.has(w)) && best > 0, best, size: own.size };
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.best - a.best || a.size - b.size)
    .slice(0, 3)
    .map((x) => x.m);
}
let metricOnlyMemo: Set<string> | null = null;
const vocabMetricOnly = (): Set<string> => (metricOnlyMemo ??= new Set(METRICS.flatMap((m) => terms(`${m.label} ${(m.aliases ?? []).join(" ")}`))));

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
  "No registered company metric answers this (it is about one document, customer, product, person, supplier, worker or department, or a count or detail, or no metric matched). Do NOT answer \"not defined\": answer it from the ERP's own data with list_endpoints -> erp_get (search / fetch for one document) and say how you computed it.";

/** More than one metric matched: they are separate figures, each given with its own label, never summed or one picked silently ("units produced" = bedframe units and sofa sets). */
export function separateFigures(hits: readonly Metric[]): { separate?: string } {
  if (hits.length < 2) return {};
  const labels = hits.map((m) => m.label);
  return { separate: `These are ${hits.length} separate figures: ${labels.join("; ")}. Give each one with its own label and unit. Never add them together into one number, and never report only one of them without saying the others exist.` };
}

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
    // Default: the erp_get path. "not defined" only for a pure company-KPI question that no registered metric answers.
    const scope = questionScope(question);
    if (scope === "detail") return { body: { system: SYSTEM_NAME, matched: false, scope, next: DETAIL_NEXT }, note: "", target: `metric?${scrubQuestion(question)}` };
    const hits = matchMetrics(question) ?? [];
    if (hits.length) return { body: { system: SYSTEM_NAME, matched: true, scope, metrics: hits.map(full), ...separateFigures(hits) }, note: "", target: `metric?${scrubQuestion(question)}` };
    if (!NOT_REGISTERED.test(question)) return { body: { system: SYSTEM_NAME, matched: false, scope, next: DETAIL_NEXT }, note: "", target: `metric?${scrubQuestion(question)}` };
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
