// ---------------------------------------------------------------------------
// mcp-round5-read.ts — two quick read tools Hookka had none for (owner
// 2026-12-13): service_cases and customer_overview. Pure summaries of what the
// person's own GETs returned (routes/mcp.ts reads, as the person).
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const ymd = (v: unknown): string => {
  const t = str(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : "";
};
const days = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const enc = encodeURIComponent;
const TOP = 10;

export const OPEN_CASE = new Set(["OPEN", "IN_PROGRESS"]);

/** Service cases: open by age, by status, by responsible unit and category, the oldest open, opened / closed in the last 30 days. */
export function summariseServiceCases(rows: Obj[], today: string, origin: string, filter: { customer: string; status: string }) {
  const cust = filter.customer.trim().toLowerCase();
  const want = filter.status.trim().toUpperCase();
  const list = rows.filter((r) => (!cust || str(r.customerName).toLowerCase().includes(cust)) && (!want || str(r.status) === want));
  const byStatus: Record<string, number> = {};
  const byUnit: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const age = { "0-7": 0, "8-30": 0, "31-60": 0, over60: 0 };
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  let opened30 = 0;
  let closed30 = 0;
  const open: { case: string; customer: string; status: string; opened: string; ageDays: number | null; unit: string; issue: string; url: string }[] = [];
  for (const r of list) {
    const st = str(r.status);
    byStatus[st] = (byStatus[st] ?? 0) + 1;
    const opened = ymd(r.createdAt ?? r.created_at);
    if (opened && opened >= since) opened30 += 1;
    if (ymd(r.closedAt) && ymd(r.closedAt) >= since) closed30 += 1;
    if (!OPEN_CASE.has(st)) continue;
    const unit = str(r.responsibleUnit ?? r.responsibleunit) || "(not set)";
    byUnit[unit] = (byUnit[unit] ?? 0) + 1;
    const cat = str(r.rootCauseCategory) || "(not set)";
    byCategory[cat] = (byCategory[cat] ?? 0) + 1;
    const a = opened ? days(opened, today) : null;
    const n = a ?? 0;
    if (n <= 7) age["0-7"] += 1;
    else if (n <= 30) age["8-30"] += 1;
    else if (n <= 60) age["31-60"] += 1;
    else age.over60 += 1;
    open.push({ case: str(r.caseNo), customer: str(r.customerName), status: st, opened, ageDays: a, unit, issue: str(r.issueDescription).slice(0, 140), url: `${origin}/service-cases/${enc(str(r.id))}` });
  }
  open.sort((x, y) => (y.ageDays ?? -1) - (x.ageDays ?? -1));
  return {
    note: "Service cases (after-sales). Open = OPEN or IN_PROGRESS. Age = days since the case was opened.",
    filter: { customer: filter.customer || null, status: want || null },
    total: list.length,
    open: open.length,
    byStatus,
    openByAgeDays: age,
    openByResponsibleUnit: byUnit,
    openByRootCause: byCategory,
    last30Days: { opened: opened30, closed: closed30 },
    oldestOpen: open.slice(0, TOP),
    ...(rows.length >= 500 ? { cut: "Only the newest 500 cases were read." } : {}),
  };
}

/** One customer: who they are, hubs, open sales orders (value), service cases, and its price list size. */
export function summariseCustomer(cust: Obj, sos: Obj[], cases: Obj[], prices: Obj[] | null, today: string, origin: string) {
  const openSo = sos.filter((r) => !["DELIVERED", "INVOICED", "CLOSED", "CANCELLED"].includes(str(r.status)));
  const money = openSo.some((r) => typeof r.totalSen === "number");
  const overdue = openSo.filter((r) => ymd(r.customerDeliveryDate) && ymd(r.customerDeliveryDate) < today);
  const openCases = cases.filter((r) => OPEN_CASE.has(str(r.status)));
  return {
    customer: {
      code: str(cust.code),
      name: str(cust.name),
      stage: str(cust.customerStage) || null,
      state: str(cust.state) || null,
      contact: str(cust.contactPerson) || null,
      phone: str(cust.phone) || null,
      paymentTerms: str(cust.paymentTerms ?? cust.creditTerms) || null,
      url: `${origin}/customers/${enc(str(cust.id))}`,
    },
    hubs: (Array.isArray(cust.deliveryHubs) ? (cust.deliveryHubs as Obj[]) : []).map((h) => ({ name: str(h.shortName) || str(h.code), state: str(h.state) || null, default: h.isDefault === true })),
    openSalesOrders: {
      count: openSo.length,
      valueRm: money ? Math.round(openSo.reduce((t, r) => t + (Number(r.totalSen) || 0), 0)) / 100 : null,
      pastCustomerDate: overdue.length,
      byStatus: openSo.reduce<Record<string, number>>((m, r) => ({ ...m, [str(r.status)]: (m[str(r.status)] ?? 0) + 1 }), {}),
      latest: openSo.slice(0, TOP).map((r) => ({ so: str(r.companySOId), status: str(r.status), customerDate: ymd(r.customerDeliveryDate) || null, url: `${origin}/sales/${enc(str(r.id))}` })),
    },
    serviceCases: { open: openCases.length, total: cases.length, oldestOpen: openCases.slice(-5).map((r) => ({ case: str(r.caseNo), status: str(r.status), opened: ymd(r.createdAt) })) },
    priceList: prices === null ? null : { products: prices.length },
  };
}
