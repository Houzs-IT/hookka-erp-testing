// ---------------------------------------------------------------------------
// kpi-catalog.ts — the KPIs that exist, and how each one is scored.
//
// Owner 2026-08-06: monthly settlement, assigned to a PERSON by Super Admin,
// and the person sees only their own card.
//
// Two shapes, deliberately:
//
//   GATE  — pass or fail, nothing in between. The owner's rule for the
//           customer's delivery date is "绝对不可以 overdue … 这是最低原则".
//           Expressing that as "96% on time" would say the opposite: that 4%
//           late is acceptable. A missed gate CAPS the whole score instead.
//   RATIO — target vs actual, reported as attainment %. Everything else.
//
// Every KPI names the query that produces it (src/api/lib/kpi-metrics.ts) and
// a drill-down route, because a number nobody can click is a number nobody
// trusts — the first question is always "which ones?".
//
// `available: false` means the data to compute it does not exist yet. Those
// are listed on the card, greyed, contributing nothing — so a half-built
// scorecard looks half-built rather than quietly scoring out of three.
// ---------------------------------------------------------------------------

/**
 * Every KPI is weighted the same way.
 *
 * There WAS a GATE shape that capped the whole month at 60 when the customer's
 * promised date was missed. Owner 2026-08-06: "我还是可以 assign，assign 是
 * assign 啊，为什么你要 cap 呢？应该说我 assign 这个东西给那个人，那个人就要顾."
 * Fair — assigning a KPI already makes it that person's to look after, and a
 * cap punishes twice for one miss while making the other five KPIs pointless
 * in a month where it happened. The shape is kept only so old assignment rows
 * keep loading; nothing caps any more.
 */
export type KpiShape = "GATE" | "RATIO";

/**
 * How the ACTUAL number is produced.
 *
 *   AUTO      — computed from data already in the system.
 *   CHECKLIST — a fixed list of actions defined here, ticked during the month
 *               and verified by Super Admin. actual = done ÷ total.
 *   SURVEY    — five questions sent to the customer, answered 1–5.
 *   MANUAL    — the supervisor types the score in at month end.
 *
 * MANUAL was removed on 2026-08-06 and put back on 2026-08-07, because the
 * owner drew the line differently from where I had drawn it. The earlier
 * ruling ("每一个 KPI 都必须是可以量化的") stands for everything that CAN be
 * counted, and AUTO / CHECKLIST / SURVEY are all measurable — the owner's own
 * split: "Auto：也就是 measurable 的 … Checklist：肯定也是 measurable 的，就是
 * 发给顾客评估 … 而这一个就不是 measurable 的，它是属于人工评分的."
 *
 * The case that forced it is "spot the problem before it grows". You cannot
 * count it, because a month with genuinely no problems and a month where the
 * person never looked produce the same zero. Only the supervisor can tell them
 * apart, and only afterwards: "如果他没有提出任何问题，事后却又有问题发生，那他
 * 的这个分数就会被上级评得很低." Forcing that into a checklist measured whether
 * the boxes got ticked, not whether anything was actually caught.
 *
 * A MANUAL KPI is still bounded and still shown to the employee in advance —
 * what it is for, what earns a high score, what earns a low one. What it is
 * not is derivable from the database, and pretending otherwise was the error.
 */
export type KpiScoring = "AUTO" | "CHECKLIST" | "SURVEY" | "MANUAL";

/**
 * How an actual turns into an attainment percentage.
 *
 *   TARGET_RATIO       — actual ÷ target (or target ÷ actual when lower is
 *                        better). The default.
 *   PENALTY_PER_PCT    — start at 100 and subtract `penaltyPerPct` for each
 *                        percentage point of the actual. Owner 2026-08-06 on
 *                        late deliveries: "如果有 1% 的订单延迟送货，就会扣 10
 *                        分 … 如果达到 10% 延迟，最多也就扣完这 100% 的分数."
 *                        A ratio cannot express that — 1% late against a target
 *                        of 0 divides by zero, and against a target of 100%
 *                        on-time it barely moves the number.
 *   PENALTY_PER_UNIT   — start at 100 and subtract `penaltyPerUnit` for each
 *                        WHOLE UNIT of the actual, where the actual is already
 *                        a count rather than a percentage. Owner 2026-08-07 on
 *                        invoicing: "一张单迟一天就扣10分 … 5张单1天就50分."
 *                        Five documents each one day late is the same fifty
 *                        points as one document five days late, which is what
 *                        the owner intends — the unit is the document-day.
 *                        `graceDays` units are free before the penalty starts.
 *   SURVEY_MEAN        — the average of the answers, already a 0–100 figure.
 *   MANUAL_SCORE       — the supervisor's number IS the attainment. No maths.
 *   COMPOSITE          — the metric already blended two or more halves and
 *                        handed back a finished 0–100 score.
 *   EFFICIENCY_BANDS   — piecewise, and steep below the floor. Owner
 *                        2026-08-07: "达到 80%：基本上还能拿得到 60 分 … 低于
 *                        80%（可能在 75% 之下）：直接 0 分." A straight ratio
 *                        would pay 80 points for 80% efficiency, which reads as
 *                        "80% is a B". It is not — it is the floor, and five
 *                        points below it the work is not worth costing.
 *
 * SURVEY_MEAN, MANUAL_SCORE and COMPOSITE are all pass-throughs. They stay
 * separate names because the
 * card explains itself differently for each, and because collapsing them would
 * make "why is this not divided by the target?" unanswerable.
 */
export type AttainmentCurve =
  | "TARGET_RATIO"
  | "PENALTY_PER_PCT"
  | "PENALTY_PER_UNIT"
  | "SURVEY_MEAN"
  | "MANUAL_SCORE"
  | "COMPOSITE"
  | "EFFICIENCY_BANDS";
/** Higher actual is better, or lower is better (a count of problems). */
export type KpiDirection = "HIGHER_IS_BETTER" | "LOWER_IS_BETTER";

export interface KpiDef {
  key: string;
  label: string;
  /** One line, shown under the label. */
  detail: string;
  shape: KpiShape;
  direction: KpiDirection;
  /** "%" | "count" | "score" — drives formatting, not maths. */
  unit: "%" | "count" | "score";
  scoring: KpiScoring;
  /**
   * Plain-English formula, shown to the EMPLOYEE on their own card.
   *
   * Owner 2026-08-06: "系统会提供一个完整的清单给员工，让他们清清楚楚地知道
   * 自己的 KPI 是如何计算和获取的." A score whose derivation is hidden gets
   * argued with instead of worked on.
   */
  formula: string;
  /**
   * What problem this KPI exists to solve.
   *
   * Owner 2026-08-06: "正常 KPI 都应该包含它的定义、标题对应的实际意思、以及它
   * 是为了解决什么问题." A title alone was ambiguous — "Customer delivery date"
   * reads as a date field, not as a measure of lateness.
   */
  purpose: string;
  /** Exactly what is counted, in the terms the shop floor uses. */
  definition: string;
  /** Step by step, how the number is produced. */
  measurement: string[];
  /** CHECKLIST only — the actions that make up the month. */
  checklistItems?: string[];
  /** SURVEY only — the questions, each answered 1–5. */
  surveyQuestions?: string[];
  /**
   * SURVEY only — what 1 through 5 MEAN, index 0 = 1 star.
   *
   * Owner 2026-08-07: "最高是 Excellent，最小是 Poor，中间是 Acceptable，第四个
   * 是？" A bare 1–5 gets answered differently by every customer — some treat 3
   * as "fine", others as a complaint — and an average across those is not a
   * measurement of anything. Naming each rung makes the replies comparable.
   */
  surveyScale?: string[];
  curve?: AttainmentCurve;
  /** PENALTY_PER_PCT only — points lost per percentage point. */
  penaltyPerPct?: number;
  /**
   * PENALTY_PER_PCT only — the early-delivery bonus. Every `earlyStepPct` of
   * orders delivered before the promised date earns `earlyBonusPerStep` points,
   * up to `earlyMaxBonus`. The bonus only wins back late points: the score
   * never goes above 100 (owner 2026-10-05). Late points keep falling below 0
   * and the bonus is added on top (HK-0129, Violet 2026-11-03).
   */
  earlyStepPct?: number;
  earlyBonusPerStep?: number;
  earlyMaxBonus?: number;
  /**
   * PENALTY_PER_PCT only — an order promised within `urgentDays` of its order
   * date is urgent. Urgent orders leave the late % and early % and earn
   * urgent points on their own (owner 2026-10-13): `urgentBasePoints` at 0%
   * on time or early, plus `urgentPointsPerStep` for every `urgentStepPct`,
   * and `urgentFullPoints` at 100%.
   */
  urgentDays?: number;
  urgentBasePoints?: number;
  urgentStepPct?: number;
  urgentPointsPerStep?: number;
  urgentFullPoints?: number;
  /** PENALTY_PER_UNIT only — points lost per whole unit of the actual. */
  penaltyPerUnit?: number;
  /**
   * Units allowed before the penalty starts. Applies to PENALTY_PER_UNIT, and
   * is what lets the card report the real average rather than the excess.
   */
  graceDays?: number;
  /** EFFICIENCY_BANDS — the floor, what it scores, and where the score hits 0. */
  efficiencyFloorPct?: number;
  efficiencyFloorScore?: number;
  efficiencyZeroPct?: number;
  /** MANUAL only — what earns a high score, and what earns a low one. */
  ratingGuide?: string[];
  /** Suggested target; the assignment row overrides it per person. */
  defaultTarget: number;
  /**
   * A STARTING POINT for the weight box, not a fixed property of the KPI.
   *
   * Owner 2026-08-06: "我们 assign 给一个人的时候，我们再重新 set 过他的 KPI 的
   * 权重会比较好，不要直接特定一个 KPI 的权重是多少" — the same KPI matters
   * differently to different jobs, so the weight belongs to the assignment.
   */
  defaultWeight: number;
  /** False only while a data source genuinely does not exist. */
  available: boolean;
  /** Why it is not available, shown on the card. */
  blockedBy?: string;
  /**
   * Where "See the list →" goes — and it must land on EXACTLY the rows this
   * KPI counted, filtered, for the month on the card.
   *
   * Owner 2026-08-07: "如果是 showable 的话，就要确保这些全部数据是可以被看到的."
   * A link to the unfiltered list is not a drill-down, it is a number and a
   * different number side by side. If a page cannot honour the filter, the
   * right move is to DELETE this field, not to link anyway — a missing link is
   * honest.
   *
   * `{period}` is substituted with the card's YYYY-MM by `drillHref`
   * (src/lib/kpi-drill.ts). Omit the token only for a KPI that is genuinely
   * point-in-time rather than monthly.
   */
  drillPath?: string;
  /** Which roles this KPI is offered for. */
  roles: string[];
  /**
   * Factory employees only (owner 2026-12-01, docs/features/worker-kpi.md).
   * The figure is the WORKER'S OWN (their job cards, their punches, their QC
   * fails), so it has no meaning for an office account, which carries no
   * employee link. The assign route refuses it for an office account.
   */
  workerOnly?: boolean;
}

/**
 * Retained so stored rows and the API shape stay readable, but NOT applied.
 * See the note on KpiShape — the owner's ruling is that an assigned KPI is
 * weighted like any other.
 */
export const GATE_FAIL_CAP = 60;

/**
 * The scoring numbers Super Admin can change from the Library tab, per KPI.
 * One set for the whole company, stored in kpi_rule_settings. A KPI not listed
 * here has no editable rules.
 */
export const EDITABLE_RULES = {
  customer_delivery_date: [
    "penaltyPerPct", "earlyStepPct", "earlyBonusPerStep", "earlyMaxBonus", "urgentDays",
    "urgentBasePoints", "urgentStepPct", "urgentPointsPerStep", "urgentFullPoints",
  ],
} as const satisfies Record<string, ReadonlyArray<keyof KpiDef>>;

export type RuleField = (typeof EDITABLE_RULES)[keyof typeof EDITABLE_RULES][number];
export type KpiRules = Partial<Record<RuleField, number>>;

export function editableRules(key: string): readonly RuleField[] {
  return (EDITABLE_RULES as Record<string, readonly RuleField[]>)[key] ?? [];
}

type UrgentRule = "urgentBasePoints" | "urgentStepPct" | "urgentPointsPerStep" | "urgentFullPoints";

/**
 * The urgent points rule with Violet's numbers as the fallback (owner
 * 2026-10-13): 0% → 5, +5 per 10%, 100% → 60. Editable from the Library.
 */
function urgentRule(def: Partial<Pick<KpiDef, UrgentRule>>) {
  const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v != null ? Number(v) : d);
  return {
    base: n(def.urgentBasePoints, 5),
    step: n(def.urgentStepPct, 10),
    per: n(def.urgentPointsPerStep, 5),
    full: n(def.urgentFullPoints, 60),
  };
}

/** Full steps of `step`% in a share below 100%. */
const urgentSteps = (pct: number, step: number) => (step > 0 ? Math.floor(pct / step + 1e-9) : 0);

/** Points for the share of urgent orders delivered on time or early. */
export function urgentPoints(def: Partial<Pick<KpiDef, UrgentRule>>, onTimePct: number): number {
  const r = urgentRule(def);
  if (onTimePct + 1e-9 >= 100) return r.full;
  return r.base + urgentSteps(onTimePct, r.step) * r.per;
}

/**
 * The delivery KPI's wording, built from its numbers so the card can never
 * describe a rule different from the one that scored it.
 */
function deliveryText(
  per: number, step: number, bonus: number, max: number, urgentDays: number,
  urgent: Partial<Pick<KpiDef, UrgentRule>>,
): Pick<KpiDef, "detail" | "formula" | "measurement"> {
  const zeroAt = per > 0 ? Math.round((100 / per) * 10) / 10 : null;
  const lateRows: string[] = [];
  if (zeroAt !== null) {
    for (let i = 0; i < zeroAt; i++) lateRows.push(`${i}% → ${Math.round((100 - i * per) * 10) / 10}`);
    const worse = Math.round((zeroAt + 10) * 10) / 10;
    lateRows.push(`${zeroAt}% → 0`, `worse goes below 0, e.g. ${worse}% → ${Math.round((100 - worse * per) * 10) / 10}`);
  }
  const earlyRows: string[] = [];
  if (step > 0 && bonus > 0 && max > 0) {
    earlyRows.push(`under ${step}% → 0`);
    const steps = Math.ceil(max / bonus);
    for (let k = 1; k <= steps; k++) {
      earlyRows.push(`${k * step}%${k === steps ? " or more" : ""} → +${Math.min(max, k * bonus)}`);
    }
  }
  const u = urgentRule(urgent);
  const urgentRows: string[] = [];
  if (u.step > 0) {
    for (let k = 0; k * u.step < 100; k++) urgentRows.push(`${k * u.step}% → ${u.base + k * u.per}`);
  } else {
    urgentRows.push(`under 100% → ${u.base}`);
  }
  urgentRows.push(`100% → ${u.full}`);
  return {
    detail: `Every 1% of orders delivered late costs ${per} points`,
    formula:
      `100 − (late % × ${per}), can go below 0, + early bonus + urgent points, kept between 0 and 100.` +
      (zeroAt !== null ? ` ${zeroAt}% late scores 0 before the bonuses; worse than that is negative and eats into them.` : ""),
    measurement: [
      "Take the date promised to the customer on the sales order. Our own internal estimate is never used.",
      "Find the date the goods were DELIVERED, on the Malaysia calendar. An order sent in several deliveries is judged on its LAST one, because the customer has their order only when the last piece arrives.",
      "An order still waiting for any of its deliveries is left out until it is fully delivered. It counts in the month its last delivery arrives.",
      `An urgent order is one promised within ${urgentDays} days of its order date. Urgent orders are scored on their own (urgent points below) and are left out of the late % and early %.`,
      "Late % = the other orders delivered after the promised date ÷ the other orders fully delivered that month × 100. Early % is the same for orders delivered before it; delivered on the day is neither.",
      zeroAt !== null
        ? `Late points, starting at 100 and losing ${per} per 1% late: ${lateRows.join(" · ")}.`
        : "Late orders cost no points.",
      earlyRows.length
        ? `Early bonus, added after the late points (even below 0): ${earlyRows.join(" · ")}.`
        : "Delivering early earns nothing extra.",
      `Urgent points, for the share of urgent orders delivered on time or early: ${urgentRows.join(" · ")}. A month with no urgent orders adds nothing.`,
      "Score = late points + early bonus + urgent points. It never goes above 100 or below 0.",
      "That score is then multiplied by whatever weight this KPI was assigned.",
    ],
  };
}

/**
 * The catalogue entry with the company's saved rules applied, wording
 * included. Unknown or non-editable fields in `rules` are ignored.
 */
export function withRules(def: KpiDef, rules?: KpiRules): KpiDef {
  const fields = editableRules(def.key);
  if (!fields.length || !rules) return def;
  const d: KpiDef = { ...def };
  for (const f of fields) {
    const v = Number(rules[f]);
    if (rules[f] != null && Number.isFinite(v)) d[f] = v;
  }
  if (d.key === "customer_delivery_date") {
    Object.assign(d, deliveryText(d.penaltyPerPct!, d.earlyStepPct!, d.earlyBonusPerStep!, d.earlyMaxBonus!,
      d.urgentDays!, d));
  }
  return d;
}

export const KPI_CATALOG: KpiDef[] = [
  {
    key: "customer_delivery_date",
    label: "On-time delivery to the customer's promised date",
    ...deliveryText(10, 10, 1, 5, 7, {}),
    shape: "RATIO",
    direction: "LOWER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    curve: "PENALTY_PER_PCT",
    penaltyPerPct: 10,
    // Owner 2026-10-05: 10% early → +1 … 50% early → +5.
    earlyStepPct: 10,
    earlyBonusPerStep: 1,
    earlyMaxBonus: 5,
    // Owner 2026-10-08: ordered 1/10, promised 7/10 is urgent.
    urgentDays: 7,
    // Owner 2026-10-13: 0% on time or early → 5, +5 per 10%, 100% → 60.
    urgentBasePoints: 5,
    urgentStepPct: 10,
    urgentPointsPerStep: 5,
    urgentFullPoints: 60,
    purpose:
      "A late delivery is the one failure the customer always notices. Everything else in the factory can slip; this is the promise we made.",
    definition:
      "The PERCENTAGE of sales orders fully delivered in the month whose LAST delivery arrived after the date promised to that customer. Counted once per order, not per delivery note — a customer promised one date was let down once, however many trips it took. Urgent orders are scored apart.",
    defaultTarget: 0,
    defaultWeight: 30,
    available: true,
    // Opens the Sales list narrowed to the orders this % was computed from,
    // for this month. The id set comes from
    // GET /api/sales-orders/late-to-customer, which reads the same rows and
    // verdict as `customerDeliveryLate` (on-time-delivery.ts).
    drillPath: "/sales?filter=late-to-customer&period={period}",
    roles: ["OFFICE", "SALES"],
  },
  {
    key: "setup_completeness",
    label: "Product master data completeness",
    detail: "Every active SKU carries the four things production and quoting need",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    purpose:
      "An SKU missing its price, volume, fabric usage or routing cannot be quoted, planned or costed. The gap surfaces later as a rush, a wrong price, or a job card nobody can schedule.",
    definition:
      "The share of ACTIVE products that have ALL FOUR of: a selling price, a cubic volume (m³), a fabric usage figure, and an ACTIVE BOM template that actually contains routing steps.",
    measurement: [
      "Count every product with status ACTIVE.",
      "A product counts as complete only when all four are present — price > 0, unit_m3 > 0, fabric_usage > 0, and an ACTIVE BOM template whose routing list is not empty.",
      "An empty BOM template counts as INCOMPLETE. 45% of templates on file have no routing in them, and the daily report has been reading those as fine.",
      "Score = complete ÷ active × 100. Everything present is 100; the score IS the share finished, so 80 means four SKUs in five are fully set up.",
      "The card also lists how many SKUs are missing EACH field, because 'we are at 31%' cannot be acted on and '247 have no BOM' can.",
      "WIP times are deliberately NOT part of this. They belong to production routing, not to the product record, and the daily report already tracks them separately.",
      "Sectional COMPONENTS count. 86 active SOFA SKUs (5545-1A(LHF), 5543-CSL and the like) are pieces of a set rather than something sold on its own, and all 86 carry no price, no volume, no fabric usage and no routing — they are the whole of the gap. Owner 2026-08-07 ruled they stay in: a piece we cut, sew and ship needs its own figures whether or not a customer can buy it alone.",
    ],
    formula: "Active SKUs having price + m³ + fabric usage + a BOM with routing ÷ all active SKUs × 100",
    // 100, not 95. Owner 2026-08-07: "everything 都有就代表 100 分，然后看他完成
    // 多少" — the score should BE the share finished. Against a target of 95 a
    // genuine 31.4% reported as 33.1, which is a different number for no reason
    // anyone could explain.
    defaultTarget: 100,
    defaultWeight: 20,
    available: true,
    // No {period}: this one is point-in-time. A SKU is missing its price NOW,
    // not "in July" — stamping a month on the URL would promise a filter the
    // metric itself does not apply. `?missing=` narrows to one of the four
    // fields, matching the per-field gap the card reports.
    drillPath: "/products?filter=incomplete",
    roles: ["OFFICE"],
  },
  {
    key: "documents_not_stuck",
    label: "Daily report worked down — invoices raised, exceptions cleared",
    detail: "Invoice within 3 days of dispatch, and burn down the rest of the list",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "score",
    scoring: "AUTO",
    curve: "COMPOSITE",
    penaltyPerUnit: 10,
    graceDays: 3,
    purpose:
      "Goods that shipped but were never invoiced are work already paid for by us and not yet paid for by the customer — cash sitting still, and every day it sits is a day we financed the customer for free. The rest of the daily report is the same job in a different column: a few hundred exceptions a month that are only worth raising if somebody works them down.",
    definition:
      "One score out of 100 from two halves, worth 50 each. Owner 2026-08-07: these were two KPIs and they are now one, because uninvoiced deliveries were ALSO one of the daily-report exception categories — the same failure was being charged twice. The exception half now excludes the invoice buckets, so nothing is double-counted.",
    measurement: [
      "HALF ONE — invoicing, 50 points. For every delivery order dispatched during the month, measure the days from dispatch to the invoice raised against it. No invoice yet counts up to today.",
      "3 days are allowed. Days late = the gap minus 3; invoiced on day 0–3 is not late.",
      "Add up the days late across every delivery order. Five documents one day late each = 5, the same as one document five days late — the unit is the DELIVERY ORDER, not the sales order, because several orders routinely ship on one document and billing it late is one failure, not three.",
      "That half starts at 100 and loses 10 points per day late; 10 days late scores nothing.",
      "HALF TWO — the rest of the list, 50 points. Take the exception total from the first daily snapshot in the month and from the last, EXCLUDING the uninvoiced buckets already scored above. Score = cleared ÷ opening × 100.",
      "The two halves are averaged. A half with no data to score is dropped and the other stands alone, rather than being counted as a zero.",
    ],
    formula:
      "Average of: [100 − days late × 10] and [exceptions cleared ÷ exceptions open at the start × 100, invoice buckets excluded]",
    defaultTarget: 100,
    defaultWeight: 20,
    available: true,
    // Opens the Daily Report with the uninvoiced-delivery exception already
    // expanded — the list half one is scored on — rather than the tile
    // overview. No {period}: the Daily edition is live state by design ("what
    // needs attention today"), so a month on the URL would be ignored.
    drillPath: "/daily-report?section=doNotInvoiced",
    roles: ["OFFICE"],
  },
  {
    key: "production_efficiency",
    label: "Production time efficiency",
    detail: "Standard minutes earned against production hours worked. 100% is the norm",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    curve: "EFFICIENCY_BANDS",
    // HK-0226, Violet 2026-12-22: 1% = 1 point, capped at 100. All three at 0
    // makes the bands one straight line (same numbers as department_efficiency).
    efficiencyFloorPct: 0,
    efficiencyFloorScore: 0,
    efficiencyZeroPct: 0,
    purpose:
      "Every hour a production worker is paid for is an hour we quoted against a standard time. When the floor runs below its standard, the difference is not a number in a report — it is work we sold at one price and paid for at another.",
    definition:
      "The standard minutes earned by completed job cards, divided by the hours actually worked in production departments, as a percentage. 100% means the floor produced exactly what the BOM said the work should take. Helpers (杂工) are left out on each day they scanned no job card (HK-0226 follow-up, 24 Dec 2026). A worker's own efficiency allowance is computed separately, per worker.",
    measurement: [
      "Earned minutes: every job card completed or transferred in the month, valued at its BOM standard time. A card with two people on it splits the credit.",
      "Worked hours: hours logged against production departments only. Office and admin hours are not in the denominator. A helper's hours count only on days he scanned a job card; his other days are left out.",
      "Efficiency % = earned minutes ÷ (worked hours × 60) × 100.",
      "1% = 1 point. The score is the efficiency itself: 50% scores 50, 80% scores 80, 90% scores 90, 96.7% scores 96.7.",
      "100% or better scores the full 100 points, and that is the cap. There is no bonus above 100 — beating the standard usually means the standard is wrong, not that the month was twice as good.",
      "There is no floor and no zero line: a month at 76% scores 76, not 12. Every point of efficiency counts the same from 0% to 100%.",
    ],
    formula:
      "1% = 1 pt · 50% → 50 · 80% → 80 · 90% → 90 · 100% or above → 100",
    defaultTarget: 100,
    defaultWeight: 30,
    available: true,
    // WAS "/reports/operations" — a route that has never existed. There is no
    // `operations` tab on /reports and no /reports/:tab route, so the link
    // rendered a BLANK page (2026-08-07 audit). The real home of this figure is
    // the Daily Report's Monthly Operations edition, which reads
    // /api/reports/operations.json for the month and lists per-worker
    // efficiency from the SAME computeMonthlyEfficiencyByWorker this metric
    // aggregates.
    drillPath: "/daily-report?edition=monthly&period={period}",
    roles: ["PRODUCTION", "QA"],
  },
  {
    // DEV-36, owner 2026-10-06: an office lead (R&D, Upholstery …) is scored
    // on their own department's efficiency as Dashboard Experimental shows it.
    // Kept apart from production_efficiency, which stays the payslip figure.
    key: "department_efficiency",
    label: "Department efficiency",
    detail: "The Department Performance efficiency of the departments you are assigned. 100% is the norm",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    curve: "EFFICIENCY_BANDS",
    // HK-0131, Violet 2026-11-04: 1% = 1 score. All three at 0 makes the bands
    // one straight line.
    efficiencyFloorPct: 0,
    efficiencyFloorScore: 0,
    efficiencyZeroPct: 0,
    purpose:
      "A department lead answers for how well the department's paid hours turn into finished work. The department is scored, not the people on its list: it is the number they already watch on Employees > Department Performance, so the score never comes as a surprise.",
    definition:
      "For the assigned department(s): the standard time earned by job cards completed in that department, divided by the hours clocked in that department, as a percentage — whoever did the work. Helpers (杂工) are left out on the days they scanned no job card (HK-0226 follow-up, 24 Dec 2026). Employees > Department Performance shows this figure beside its Overall figure, which keeps helpers in.",
    measurement: [
      "Department: the hours and job cards recorded IN the assigned department, by anyone who worked there. With several departments assigned, earned and clocked time are added up across them. With no department assigned, all production departments.",
      "Earned time: each job card completed or transferred in the department during the month, valued at its standard time, plus approved extra production time. Only people who clocked hours that day earn time.",
      "Clocked time: hours logged against the department during the month. A helper's hours count only on days he scanned a job card; his other days are left out.",
      "Efficiency % = earned time ÷ clocked time × 100, over the whole month.",
      "The score is the efficiency itself: 1% is 1 point, so 50% scores 50 and 79% scores 79. 100% or better scores the full 100.",
    ],
    formula:
      "1% = 1 pt · 50% → 50 · 79% → 79 · 90% → 90 · 100% or above → 100",
    defaultTarget: 100,
    defaultWeight: 30,
    available: true,
    // Opens /employees > Department Performance on the card's month
    // (src/lib/employees-deep-link.ts reads tab + month).
    drillPath: "/employees?tab=department-performance&month={period}",
    roles: ["OFFICE", "PRODUCTION", "QA"],
  },
  {
    key: "service_case_resolution",
    label: "Service cases closed inside 7 days",
    detail: "Average days from a case being raised to it being closed",
    shape: "RATIO",
    direction: "LOWER_IS_BETTER",
    unit: "count",
    scoring: "AUTO",
    curve: "PENALTY_PER_UNIT",
    penaltyPerUnit: 12.5,
    graceDays: 7,
    purpose:
      "A customer with an open complaint is a customer deciding whether to buy from us again. The cost of a service case is not the repair — it is the waiting. Closing in a week keeps a bad experience recoverable; a month makes it the thing they tell other people about.",
    definition:
      "The average number of days between a service case being raised and being closed. Cases still OPEN at the end of the month are counted too, measured up to today — otherwise the fastest way to a perfect score would be to never close anything.",
    measurement: [
      "Take every case CLOSED during the month, plus every case still open at the end of it.",
      "For each, days = from the date it was raised to the date it was closed. A case still open counts to today instead.",
      "The KPI is the AVERAGE across those cases.",
      "7 days or under scores the full 100. There is no extra credit for closing in 2 days — fast enough is fast enough.",
      "Past 7 days it loses 12.5 points per day: 8 days → 87.5, 10 days → 62.5, 12 days → 37.5, 15 days or worse → 0.",
      "A month with no cases at all reports 'no cases', not a zero — nothing to close is not a failure.",
    ],
    formula: "100 − (average days to close − 7) × 12.5. 7 days → 100, 10 days → 62.5, 15 days → 0",
    defaultTarget: 7,
    defaultWeight: 25,
    available: true,
    // Narrows the case list to the SAME set the average was taken over: cases
    // closed inside the month, plus cases still open that were raised on or
    // before it ended. `/service-cases` on its own showed every case ever
    // raised, against an average computed from a few dozen.
    drillPath: "/service-cases?filter=kpi-resolution&period={period}",
    roles: ["QA", "OFFICE"],
  },
  {
    key: "customer_satisfaction",
    label: "Customer satisfaction survey",
    detail: "Five questions, each scored 1–5 by the customer, worth 20 points each",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "SURVEY",
    curve: "SURVEY_MEAN",
    purpose:
      "We hear from customers only when something goes wrong, so the quiet ones are invisible until they leave. Asking a handful every month turns service quality into a number that moves.",
    definition:
      "Three customers a month answer five questions about how the office deals with them. Each answer is 1–5 and worth up to 20 points, so five 5s is 100 and four 5s with one 4 is 96. The KPI is the average across everyone who replied.",
    measurement: [
      "Pick about three customers and send each the five-question link. They may be the same customers as last month — what matters is that somebody is asked.",
      "Each question is answered 1–5, and every rung is named so two customers mean the same thing by a 3: 5 Excellent, 4 Good, 3 Acceptable, 2 Weak, 1 Poor.",
      "A 5 earns the full 20 points for that question, a 4 earns 16, a 3 earns 12, a 2 earns 8, a 1 earns 4.",
      "Note that 'Acceptable' is a 60, not a pass mark of 100. A customer who is simply not complaining is not a customer who is happy.",
      "One reply's score = (sum of the five answers ÷ 25) × 100.",
      "The month's figure is the average across every reply received.",
      "That figure is the attainment, multiplied by the weight assigned. At weight 20, a 96 earns 19.2 points.",
    ],
    formula: "Average across replies of (sum of five 1–5 answers ÷ 25) × 100",
    // Q1 was "how quickly do you get a quotation" until 2026-08-07. The owner
    // struck it: quoting is Sales' job, and scoring Office on somebody else's
    // response time measures the wrong department. The replacement is
    // deliberately OPEN — the other four are all specific, so one broad
    // question is where a complaint the questionnaire never thought to ask
    // about can still land.
    surveyQuestions: [
      "When you ask where your order is or when it will arrive, how clear and reliable is the answer?",
      "When you chase us or follow up, how quickly does someone come back to you?",
      "How accurate is the paperwork we send you — order confirmations, delivery notes and invoices?",
      "When something went wrong, did you hear it from us first, and did someone stay on it until it was closed?",
      "Overall, how easy are we to deal with as a supplier?",
    ],
    // Index 0 is a 1. Deliberately NOT symmetrical in tone: 3 is "Acceptable",
    // which is a pass and not a compliment, so a customer who is merely not
    // complaining lands at 60 rather than at the middle of a happy scale.
    surveyScale: [
      "Poor — it caused me a real problem",
      "Weak — below what I expect from you",
      "Acceptable — it was fine, nothing more",
      "Good — better than most suppliers I deal with",
      "Excellent — I could not ask for better",
    ],
    defaultTarget: 90,
    defaultWeight: 20,
    available: true,
    roles: ["OFFICE"],
  },
  {
    key: "problems_caught_early",
    label: "Problems raised early — before they grew",
    detail: "Rated by your supervisor at month end. Not counted by the system",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "score",
    scoring: "MANUAL",
    curve: "MANUAL_SCORE",
    purpose:
      "Most of the work is done by agents now, so the job is watching them. The cost of a missed exception is not the exception — it is the customer finding it first. Catching something early and killing it while it is small is worth more than handling it well after it has grown.",
    definition:
      "A score out of 100, given by your supervisor at the end of the month. This is the one KPI the system does NOT calculate, because it cannot: a month with genuinely nothing wrong and a month where nobody looked produce the same empty record. Only a supervisor can tell those apart, and usually only afterwards.",
    measurement: [
      "During the month, raise the problems you find — before they turn into a customer complaint, a delay or a loss.",
      "At month end your supervisor scores this out of 100 against the bands below, and writes the reason.",
      "A NORMAL month is 60–69. Nothing raised and nothing went wrong is a pass, not a failure — this KPI does not reward inventing problems to report.",
      "You go ABOVE 80 by catching something real while it was still cheap to fix. Two things earn the marks: that it was genuine, and that it was early.",
      "You go BELOW 50 only when something went wrong that was there to be found and nobody raised it. Being unlucky is not scored; not looking is.",
      "It is judged on what you RAISED, not on what you personally fixed. Passing a problem to the right person in time counts fully.",
      "The score and the supervisor's note are both shown on your card, so you can see the reason and argue with it.",
    ],
    formula: "Your supervisor's score out of 100, multiplied by this KPI's weight",
    ratingGuide: [
      "90–100 — Caught something that would have cost us. Raised it while it was still cheap to fix, and it never reached the customer. Example: spotted that a fabric on three open orders was short before cutting started, so the orders were re-planned instead of stopping the line.",
      "80–89 — Consistently ahead of the problems. Several real issues raised during the month, each early enough that handling them was routine rather than urgent. Nothing needed rescuing.",
      "70–79 — Solid. Problems were raised, but mostly once they were already visible to someone else. Nothing got worse for being noticed late.",
      "60–69 — The ordinary quiet month. Nothing significant raised, and nothing went wrong. This is the DEFAULT, not a punishment — a month with genuinely nothing to find lands here.",
      "50–59 — Nothing raised, and afterwards something surfaced that was awkward but small: a document nobody chased, a price nobody queried. Findable, but it cost us little.",
      "30–49 — Nothing raised, and something then went wrong that was clearly there to be found. The information was on a screen this person looks at.",
      "1–29 — Something was noticed and not passed on, or was raised only once the customer had already complained. This band is for withholding, not for missing.",
    ],
    defaultTarget: 100,
    defaultWeight: 20,
    available: true,
    roles: ["OFFICE", "QA", "SALES", "HR", "FINANCE", "PRODUCTION", "WAREHOUSE"],
  },
  // ---- Factory employees (owner 2026-12-01: 「类似 chee 的 KPI 我要 set 给员工也
  // 是啊 根据部门」). Each one is the worker's OWN figure, read from data the
  // factory already records. Sources and limits: docs/features/worker-kpi.md.
  {
    key: "worker_efficiency",
    label: "Personal production efficiency",
    detail: "The worker's own standard minutes earned against their production hours. 100% is the norm",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    curve: "EFFICIENCY_BANDS",
    efficiencyFloorPct: 80,
    efficiencyFloorScore: 60,
    efficiencyZeroPct: 75,
    purpose:
      "Every paid production hour was quoted against a standard time. This is the worker's own share of that: how much finished work their hours turned into.",
    definition:
      "The standard minutes of the job cards this worker completed in the month (shared cards split the credit), divided by their hours logged in production departments. It is the SAME per-worker figure the efficiency allowance pays on, so the KPI and the payslip can never disagree.",
    measurement: [
      "Earned minutes: every job card the worker completed or transferred in the month, at its BOM standard time. A card with two people on it splits the credit. Approved extra production time is added, as for the allowance.",
      "Worked hours: the worker's hours logged against production departments only.",
      "Efficiency % = earned minutes / (worked hours x 60) x 100.",
      "Helpers have no personal efficiency, the same rule as the allowance, so the line shows no figure for them.",
      "100% or better scores 100. 80% is the floor and scores 60; between them, 2 points per 1%. Below 80% it falls fast and 75% or under scores 0.",
    ],
    formula: "100% → 100 pts · 90% → 80 · 80% → 60 (the floor) · 78% → 36 · 75% or below → 0",
    defaultTarget: 100,
    defaultWeight: 40,
    available: true,
    // The Monthly Operations edition lists every worker's efficiency for the
    // month from the same computeMonthlyEfficiencyByWorker this line reads.
    drillPath: "/daily-report?edition=monthly&period={period}",
    roles: ["WORKER"],
    workerOnly: true,
  },
  {
    key: "worker_attendance",
    label: "Attendance and punctuality",
    detail: "Working days present and on time, out of the working days in the month",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "%",
    scoring: "AUTO",
    curve: "TARGET_RATIO",
    purpose:
      "A line planned for ten people that starts with eight is late all day. Turning up, and turning up on time, is the part of the job everything else waits on.",
    definition:
      "Of the month's working days (Monday to Saturday, not a public holiday, inside the worker's employment), the share where the worker clocked in by 08:15. Days on approved leave are left out, so leave never counts against anyone.",
    measurement: [
      "Working days: Monday to Saturday, minus the public holidays set in HR, from the join date (or the 1st) to the last working day (or yesterday, while the month is still running).",
      "Approved leave days, and days the attendance record marks as leave or holiday, are removed from the count.",
      "On time: clocked in at or before 08:15 (08:00 plus the 15-minute grace the payroll uses).",
      "Late: clocked in after 08:15. Absent: no clock-in at all on a working day.",
      "Attendance % = on-time days / working days x 100. Against a target of 100%, 95% scores 95.",
    ],
    formula: "On-time days / working days x 100, scored against the target",
    defaultTarget: 100,
    defaultWeight: 20,
    available: true,
    roles: ["WORKER"],
    workerOnly: true,
  },
  {
    key: "worker_quality",
    label: "Quality: no rework, no penalties",
    detail: "QC fails on the worker's own job cards plus approved worker penalties. Each one costs 20 points",
    shape: "RATIO",
    direction: "LOWER_IS_BETTER",
    unit: "count",
    scoring: "AUTO",
    curve: "PENALTY_PER_UNIT",
    penaltyPerUnit: 20,
    graceDays: 0,
    purpose:
      "A piece done twice is paid for twice and delivered late once. Getting it right first time is worth more than doing it fast.",
    definition:
      "The number of quality incidents in the month traceable to this worker: a WIP QC inspection that FAILED a job card they are a PIC on, plus each worker penalty approved against them in the month.",
    measurement: [
      "QC fails: completed WIP inspections of a job card, result FAIL, finished in the month, where the worker is PIC 1 or PIC 2 on that card.",
      "Penalties: worker penalties in APPROVED status, dated in the month, with a line for this worker.",
      "Incidents = QC fails + penalties.",
      "No incidents scores 100. Each incident takes 20 points off: 1 → 80, 2 → 60, 5 or more → 0.",
      "A month with no completed job cards and no incidents shows no figure rather than a free 100.",
    ],
    formula: "100 − 20 × (QC fails on own job cards + approved penalties)",
    defaultTarget: 0,
    defaultWeight: 20,
    available: true,
    roles: ["WORKER"],
    workerOnly: true,
  },
  {
    key: "worker_supervisor_rating",
    label: "Supervisor rating",
    detail: "Scored by the supervisor at month end. Not counted by the system",
    shape: "RATIO",
    direction: "HIGHER_IS_BETTER",
    unit: "score",
    scoring: "MANUAL",
    curve: "MANUAL_SCORE",
    purpose:
      "Some of what makes a good worker never reaches a job card: helping the next station, keeping the area safe and tidy, following instructions without being chased. Only the supervisor sees it.",
    definition:
      "A score out of 100, entered by Super Admin for the supervisor at month end, with a written reason. A month that has not been rated shows 'not yet rated', never 0.",
    measurement: [
      "At month end the supervisor scores the worker out of 100 against the bands below, and writes the reason.",
      "A normal, steady month is 60–69.",
      "The score and the reason are kept with the month.",
    ],
    formula: "The supervisor's score out of 100, multiplied by this KPI's weight",
    ratingGuide: [
      "90–100 — Went clearly beyond the job: trained or covered for others, fixed a problem at the station before it spread, needed no reminders.",
      "80–89 — Reliable and helpful all month. Follows instructions first time, keeps the area clean and safe, helps the next station without being asked.",
      "70–79 — A good, steady month with the odd reminder.",
      "60–69 — The ordinary month. Does the work asked, nothing more, nothing wrong. This is the default.",
      "40–59 — Needed repeated reminders on instructions, tidiness or safety.",
      "1–39 — A serious issue: ignored a safety rule, refused instructions, or caused a problem for others and did not raise it.",
    ],
    defaultTarget: 100,
    defaultWeight: 20,
    available: true,
    roles: ["WORKER"],
    workerOnly: true,
  },
];

export function kpiByKey(key: string): KpiDef | undefined {
  return KPI_CATALOG.find((k) => k.key === key);
}

export function kpisForRole(role: string): KpiDef[] {
  const r = (role || "").toUpperCase();
  return KPI_CATALOG.filter((k) => k.roles.includes(r));
}

/**
 * PENALTY_PER_PCT's three parts, so the card can show the sum it scored.
 * The late part has no floor: 23.1% late at 5 per 1% is -15.5, and the
 * bonuses are added to that; only the total stops at 0 (HK-0129, Violet
 * 2026-11-03, replacing owner 2026-10-08's floor on the late part).
 */
export function penaltyParts(
  def: Partial<Pick<KpiDef, "penaltyPerPct" | "earlyStepPct" | "earlyBonusPerStep" | "earlyMaxBonus" | UrgentRule>>,
  actual: number,
  earlyPct?: number | null,
  urgentOnTimePct?: number | null,
): { late: number; early: number; urgent: number } {
  const per = Number.isFinite(Number(def.penaltyPerPct)) ? Number(def.penaltyPerPct) : 10;
  const step = Number(def.earlyStepPct) || 0;
  const early = Number(earlyPct) || 0;
  return {
    late: Math.round((100 - actual * per) * 10) / 10,
    early:
      step > 0 && early > 0
        ? Math.min(
            Number(def.earlyMaxBonus) || 0,
            Math.floor(early / step + 1e-9) * (Number(def.earlyBonusPerStep) || 0),
          )
        : 0,
    urgent: urgentOnTimePct == null ? 0 : urgentPoints(def, urgentOnTimePct),
  };
}

/**
 * The delivery card's "Your result" lines: each part's orders, % and points,
 * from the same penaltyParts the score is added up from.
 */
export function deliveryBreakdown(
  def: Partial<Pick<KpiDef, "penaltyPerPct" | "earlyStepPct" | "earlyBonusPerStep" | "earlyMaxBonus" | UrgentRule>>,
  actual: number,
  earlyPct: number | null | undefined,
  urgentOnTimePct: number | null | undefined,
  n: { late: number; early: number; judged: number; urgentOnTime: number; urgentJudged: number },
): string[] {
  const p = penaltyParts(def, actual, earlyPct, urgentOnTimePct);
  const per = Number.isFinite(Number(def.penaltyPerPct)) ? Number(def.penaltyPerPct) : 10;
  const step = Number(def.earlyStepPct) || 0;
  const bonus = Number(def.earlyBonusPerStep) || 0;
  const steps = step > 0 ? Math.floor((Number(earlyPct) || 0) / step + 1e-9) : 0;
  const u = urgentRule(def);
  const uSteps = urgentOnTimePct == null ? 0 : urgentSteps(urgentOnTimePct, u.step);
  return [
    `Late: ${n.late} of ${n.judged} orders = ${actual}% late → ${p.late} points` +
      ` (100 − ${actual} × ${per} = ${p.late})`,
    `Early: ${n.early} of ${n.judged} orders = ${earlyPct ?? 0}% early → +${p.early} points` +
      (step > 0 && bonus > 0
        ? ` (${steps} full ${step}% step(s) × +${bonus} = +${steps * bonus}${steps * bonus > p.early ? `, capped at +${p.early}` : ""})`
        : ""),
    urgentOnTimePct == null
      ? "Urgent: no urgent orders this month → +0 points"
      : `Urgent: ${n.urgentOnTime} of ${n.urgentJudged} urgent orders on time or early = ${urgentOnTimePct}% → +${p.urgent} points` +
        (urgentOnTimePct + 1e-9 >= 100
          ? ` (100% → ${u.full})`
          : ` (${u.base} + ${uSteps} full ${u.step}% step(s) × ${u.per} = ${p.urgent})`),
  ];
}

/**
 * Attainment as a percentage of target, capped at 120.
 *
 * Capped because an uncapped ratio lets one runaway metric paper over a
 * failure elsewhere — 300% on the easy one would cancel 0% on the hard one.
 * Floored at 0 so a bad month cannot produce negative points.
 */
export function attainment(
  def: Pick<KpiDef, "direction"> &
    Partial<
      Pick<
        KpiDef,
        | "curve"
        | "penaltyPerPct"
        | "earlyStepPct"
        | "earlyBonusPerStep"
        | "earlyMaxBonus"
        | UrgentRule
        | "penaltyPerUnit"
        | "graceDays"
        | "efficiencyFloorPct"
        | "efficiencyFloorScore"
        | "efficiencyZeroPct"
      >
    >,
  target: number,
  actual: number,
  /** PENALTY_PER_PCT only — % of orders delivered early, for the bonus. */
  earlyPct?: number | null,
  /** PENALTY_PER_PCT only — % of urgent orders on time or early; null with none. */
  urgentOnTimePct?: number | null,
): number {
  if (!Number.isFinite(actual)) return 0;

  // Straight penalty off a perfect start. Used where the target is zero and a
  // ratio would divide by it. The early bonus can win points back but never
  // lifts the score past 100.
  if (def.curve === "PENALTY_PER_PCT") {
    const p = penaltyParts(def, actual, earlyPct, urgentOnTimePct);
    return Math.max(0, Math.min(100, Math.round((p.late + p.early + p.urgent) * 10) / 10));
  }
  // Same shape, but the actual is a COUNT (document-days late) rather than a
  // percentage, so nothing is normalised by a denominator first.
  if (def.curve === "PENALTY_PER_UNIT") {
    const per = Number(def.penaltyPerUnit) || 10;
    // Units inside the grace window are free, so the ACTUAL can stay the real
    // figure the card shows — "9.4 days average", not "2.4 days over".
    const grace = Number(def.graceDays) || 0;
    const over = Math.max(0, actual - grace);
    return Math.max(0, Math.min(120, Math.round((100 - over * per) * 10) / 10));
  }
  // A survey mean, a supervisor's rating and a blended score are all already
  // the attainment.
  // Piecewise: full marks at 100%, the floor scores its stated points, and it
  // falls to nothing a few points below. Two straight lines, not a ratio.
  if (def.curve === "EFFICIENCY_BANDS") {
    const floor = Number(def.efficiencyFloorPct ?? 80);
    const floorScore = Number(def.efficiencyFloorScore ?? 60);
    const zero = Number(def.efficiencyZeroPct ?? 75);
    if (actual >= 100) return 100;
    if (actual >= floor) {
      const slope = (100 - floorScore) / (100 - floor);
      return Math.round((floorScore + (actual - floor) * slope) * 10) / 10;
    }
    if (actual > zero) {
      return Math.round(((actual - zero) / (floor - zero)) * floorScore * 10) / 10;
    }
    return 0;
  }
  if (
    def.curve === "SURVEY_MEAN" ||
    def.curve === "MANUAL_SCORE" ||
    def.curve === "COMPOSITE"
  ) {
    return Math.max(0, Math.min(120, Math.round(actual * 10) / 10));
  }

  if (!Number.isFinite(target)) return 0;
  if (def.direction === "HIGHER_IS_BETTER") {
    if (target <= 0) return actual > 0 ? 120 : 0;
    return Math.max(0, Math.min(120, Math.round((actual / target) * 1000) / 10));
  }
  // LOWER_IS_BETTER: hitting target = 100%, and it degrades from there.
  if (actual <= target) return Math.min(120, target === 0 ? 100 : 100);
  if (target <= 0) return 0;
  return Math.max(0, Math.round((target / actual) * 1000) / 10);
}


/** How a person's KPI score turns into money, if at all. */
export type PayoutMode = "MONTHLY_CASH" | "SCORE_ONLY";

/**
 * One rung of the ladder.
 *
 * A rung pays EITHER a percentage of the pot or a flat sum. Owner 2026-08-06:
 * "can by amount also can by %". Both are in use in practice — a percentage
 * scales when the pot is reviewed, a flat sum is what people actually
 * negotiate ("hit 80 and you get RM 800"). `payAmountSen` wins when set, so a
 * rung can be pinned without disturbing the others.
 */
export interface PayoutBand {
  minScore: number;
  payPct: number;
  /** Flat sum for this rung, in sen. Overrides payPct when set. */
  payAmountSen?: number | null;
}

/**
 * The default ladder.
 *
 * Banded rather than straight-line, and deliberately so. A linear scale gives
 * nobody a reason to push 74 to 76 — two more points is two more percent of
 * the pot. A band means 79 → 80 jumps a whole rung, 60% to 80%, which is where
 * the pull comes from. The cliff at each boundary is the mechanism, not a
 * side effect.
 *
 * Below 60 pays nothing. Owner 2026-08-06: "如果是 50 分的话，是不是就直接拿不
 * 到了?" — yes. A straight line would pay 30% of the pot for a 30% month, and
 * that reads as a reward for missing.
 *
 * Ordered high to low; the first rung the score reaches wins.
 */
export const DEFAULT_PAYOUT_BANDS: PayoutBand[] = [
  { minScore: 90, payPct: 100 },
  { minScore: 80, payPct: 80 },
  { minScore: 70, payPct: 60 },
  { minScore: 60, payPct: 40 },
];

export interface PayoutSettings {
  mode: PayoutMode;
  /** The pot at the top band, in sen. */
  amountSen: number;
  /** Rungs, high to low. Empty falls back to DEFAULT_PAYOUT_BANDS. */
  bands: PayoutBand[];
}

export const DEFAULT_PAYOUT: PayoutSettings = {
  mode: "SCORE_ONLY",
  amountSen: 0,
  bands: DEFAULT_PAYOUT_BANDS,
};

/** The rung a score lands on, or null when it is below them all. */
export function bandFor(
  score: number | null,
  bands: PayoutBand[] = DEFAULT_PAYOUT_BANDS,
): PayoutBand | null {
  if (score === null || !Number.isFinite(score)) return null;
  // Fall back on an EMPTY list exactly as payoutSen does. A default parameter
  // only covers `undefined`, so an explicit [] slipped through here while the
  // money fell back — the card would have said "below the lowest band" beside
  // a full payout. The two must answer from the same ladder.
  const use = bands.length ? bands : DEFAULT_PAYOUT_BANDS;
  const ordered = [...use].sort((a, b) => b.minScore - a.minScore);
  return ordered.find((b) => score >= b.minScore) ?? null;
}

/**
 * What the month pays.
 *
 * SCORE_ONLY always returns 0 — the score still exists, it is simply not money
 * this month; the owner settles those at year end.
 */
export function payoutSen(score: number | null, s: PayoutSettings): number {
  if (s.mode !== "MONTHLY_CASH") return 0;
  const band = bandFor(score, s.bands?.length ? s.bands : DEFAULT_PAYOUT_BANDS);
  if (!band) return 0;
  // A flat rung stands on its own — it does not need a pot behind it, which is
  // the point of pinning one.
  if (band.payAmountSen != null && Number.isFinite(band.payAmountSen)) {
    return Math.max(0, Math.round(band.payAmountSen));
  }
  if (s.amountSen <= 0) return 0;
  return Math.round((s.amountSen * band.payPct) / 100);
}

/** What a rung is worth, for display. */
export function bandValueSen(band: PayoutBand, potSen: number): number {
  if (band.payAmountSen != null && Number.isFinite(band.payAmountSen)) {
    return Math.max(0, Math.round(band.payAmountSen));
  }
  return Math.round((potSen * band.payPct) / 100);
}
