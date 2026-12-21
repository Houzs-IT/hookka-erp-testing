# Forecast in three columns, sales by customer, trade-finance plans, P&L forecast — design

> **Last verified: 2026-11-10** (section 5's supplier ticks) against `src/lib/cashflow-forecast.ts`, `src/api/routes/accounting.ts` (`GET` / `PUT /cashflow-forecast-inputs`), `src/pages/accounting/index.tsx` and `src/pages/accounting/tf-supplier-picker.tsx`. The rest: **2026-11-09** against `src/lib/cashflow-forecast.ts`, `src/lib/forecast-pnl.ts`, `src/lib/trade-finance.ts`, `src/api/routes/accounting.ts` (`GET /cashflow-forecast`, `GET` / `PUT /forecast`, `GET /trade-finance`, `GET /pl-monthly`), `src/pages/forecast.tsx`, `src/pages/accounting/index.tsx` and read-only production data.

> Status: agreed with the owner in chat on 2026-11-09, item by item, ending with 「可以」. Building waits
> for the owner's 「做」. This builds on `docs/superpowers/specs/2026-11-08-cash-flow-forecast-design.md`
> (called "the base spec" below), which stays true except where this document says otherwise.
> This repo is public, so this document carries no amounts and no counterparty names; the owner's
> handover file keeps the measured figures.
> Each decision is tagged **[owner]** (the owner decided it) or **[my call]** (Claude chose it and the
> owner can still change it).

## 1. Intent

The owner's words: 「我觉得我的 cash flow 显示的是每个月要有三个 column，一个是 live 的数据，一个是根据现有的数据算接下来一两个月的 cash flow，一个是根据我 forecast PNL 的数据反推接下来多个月的 cash flow in 和 out」, and 「我的 PNL 我也是想要把 forecast 和 live 的对比可以吗？像 cash flow 一样」.

Today the Cash Flow forecast has one Forecast column a month, built from documents (invoices, bills, trade-finance due dates) plus salaries and expenses scaled from the Forecast P&L. Documents only reach a month or two ahead. The owner also plans months further out in the Forecast P&L, and wants that plan turned into cash, side by side with the document view and with what actually happened. The same comparison is wanted on the P&L.

Four parts, built in this order (section 8):

1. Forecast P&L: sales keyed by customer (section 4).
2. Cash Flow: a third column a month, "P&L forecast" (sections 2 and 3).
3. Trade finance: planned drawdowns keyed on the Cash Flow page (section 5).
4. Monthly P&L: a Forecast toggle, forecast beside actual (section 6).

Non-goals: no ledger entries, no documents, nothing posted by any of this; no change to the actual columns of either report; no forecast for the Sofa / Bedframe product-line views.

## 2. Cash Flow: three columns a month [owner]

- With the Forecast toggle on, each month has up to three columns: **Actual**, **Docs forecast** and **P&L forecast**, under one month heading. [my call on the words; the owner called them "live", "根据现有的数据" and "根据我 forecast PNL"]
- **Docs forecast** is today's Forecast column, unchanged (base spec sections 5 to 6.4), plus the planned trade-finance drawdowns of section 5.
- **P&L forecast** is new (section 3).
- **Past months and the current month** show all three, so the owner can see which forecast came closer to the actual. [owner, after it was explained: the base spec's as-at-the-1st rule stays for the Docs forecast; the P&L forecast of a past month is simply what the plan put in that month]
- **Future months** (only on the current month's statement, as today) show Docs forecast and P&L forecast. Docs forecast stops where documents stop, as today; a month beyond that shows the P&L forecast alone. P&L forecast reaches as far as the Forecast P&L has months, plus the collection and payment delays of section 3, and at least as far as the Docs forecast (so the money both carry lands in both). Future months stop at twelve months ahead; only the repayment of a planned drawdown (section 5) may stretch them to fifteen. [my call on the caps and on not printing an empty Docs column; built in batch (b)]
- **Bank b/f and c/f** chain per forecast kind, the same rule as today: a past or current month's forecast b/f is the actual b/f; a future month's Docs b/f is the previous month's Docs c/f, and the same for P&L.
- Toggle off: the statement is exactly what it is today (the golden pin in `tests/cashflow-engine-forecast.test.mjs` stays).
- **Colours, never red** [owner, 2026-11-09: 「forecast 的 background 可以不要红色吗？红色对我来说是 negative」「docs forecast 和 P&L forecast background colour 要不一样」「cash surplus 红色字体让人很容易误会是 negative」]: a forecast column is told by its background, the Docs forecast on blue, the P&L forecast on lavender (Monthly P&L's forecast too, being the Forecast P&L); headings in the same blue / purple over a dashed rule. The colour runs down to the totals: on a subtotal or result row (Cash Surplus / (Deficit), Gross profit, Net profit) a shade deeper of the same blue / lavender, so the row still reads as a total and the two forecasts stay apart on it. The figures read like any other cell: black, a negative in the report's own negative colour and brackets, a zero pale. The pressed Forecast toggle is blue. [my call on the exact colours]
- The drill under a line lists the P&L forecast items too: which Forecast P&L month and line fed the cell (for money in, which customer and term). [my call]
- Implementation note [my call]: the P&L forecast gets its own column key (`fp:YYYY-MM`) beside `fc:YYYY-MM`, so `buildStatement` places both kinds of leg the way it places today's.

## 3. The P&L forecast column [owner unless tagged]

Amounts are exactly the Forecast P&L page's figures for that month (`forecastMonthFigures` in `src/lib/forecast-pnl.ts`: a % line = the month's sales × %, an RM line = as keyed, the department supersede rule included). Unlike the Docs forecast (base spec 6.2), nothing here is scaled by receipts.

### 3.1 Money in

- Each customer's forecast sales of month S (section 4) arrive in S + that customer's term in months, read from `customers.creditTerms` with the base spec's parser (NET30 → 1, NET60 → 2, CASH or C.O.D. → 0; blank or unreadable → 1). The "Other" row arrives after 1 month. [owner]
- A month keyed only as a total, with no customer rows: the total is split by the share of each term in the customer invoices of the three complete calendar months before today. If there were none, all of it arrives after 1 month. [my call on the window and the fallback]
- Placed on the debtor control's line (TRADE DEBTORS), like the Docs forecast's receipts. No "Overdue" row: this column is a plan, not documents. [my call]
- Other-income lines of the Forecast P&L arrive in their own month, on their account's line. [my call]

### 3.2 Money out

| Forecast P&L line | Paid in |
|---|---|
| Materials (`cat:<TYPE>` rows) | Spread over the months by the terms of the suppliers that kind of material was bought from. The weights are the PI material lines of the three complete calendar months before today, by amount, grouped by the statement's own four material categories (Fabric, Wooden, Filler, Other & Packaging, `rawMaterialLineFor`), and each supplier's `paymentTerms`; a type takes its category's mix. A category with no such purchases is paid after 1 month. The amount sits on a Raw Materials line named after the type, which nests under that category's purchase parent (a single-group type shares the actual group's line). [owner: 按供应商的 term; my call on the window, the category bridge and the fallback] |
| Carriage and SST rows | The month itself. [my call] |
| Salaries: department rows (production and non-production), staff-salary and 750-x accounts, and the statutory contributions (EPF, SOCSO, EIS) | The next month. [owner] |
| Factory overhead | The month itself. [owner] |
| Other operating expenses | The month itself. [owner] |
| Depreciation, amortisation, written-off, trade-finance interest | Not forecast: no cash moves. [owner for the first three; trade-finance interest is in section 5] |

Section placement follows base spec 6.2: the owner's account map first, then the defaults; a department row on that department's salary line; a material type under Raw Materials on the purchase line of that type (the actual statement's own nesting).

### 3.3 In both forecast columns [owner]

The same amounts appear in the Docs forecast and the P&L forecast:

- Capex & financing keyed amounts (base spec 6.4).
- Planned payments (base spec 6.3).
- Trade finance: repayments of draws already made, on their due dates (base spec 6.1), and the planned drawdowns of section 5.

## 4. Forecast P&L: sales by customer [owner]

- On the Forecast P&L page (`src/pages/forecast.tsx`), under the Sales row: one row per customer, and an "Other" row for sales to customers not in the list yet. Each month has a cell per row. [owner: 「根据 customer 去 key-in 他的预计 sales」]
- In a month where any customer cell is keyed, Sales is the sum of the customer rows and cannot be typed. A month with no customer cells keeps today's single Sales input. [owner: Sales 总数自动等于各客户加起来]
- Every % line keeps reading the month's Sales, so nothing the owner keyed changes. [owner]
- Customer rows: the customers master, sorted by name; a customer keyed earlier stays listed even when inactive. [my call]
- A new month does not copy the customer cells of the previous month (it still copies the %, as today). [my call]
- Storage: kv `forecast_pnl.months[ym].salesByCustomer` = `{ "<customer id>": sen, "other": sen }`. `PUT /forecast` keeps the field, drops zeros, and writes `salesSen` = the sum whenever the field has any cell, so every reader of `salesSen` (the Finance Dashboard, base spec 6.2, `forecastMonthFigures`) reads the same total. [my call]

## 5. Trade finance: planned drawdowns [owner]

The owner's words: 「我认为应该是手动输入或调整」.

- In the Capex & financing popup, below the CAPEX and Loan groups, one block per trade-finance facility (`getTfSources`): an input row **Drawdown**, one cell a month for the same twelve months. A cell is what the owner expects the lender to pay suppliers for us that month. [owner]
- **Fill from bills** (a button): fills each month with the bills the Docs forecast expects that month from suppliers this facility has paid before (the draws' `paidSupplier`), capped so the facility's owed amount stays within its limit. The owner then changes any cell. [owner: 输入或调整]
- **Fill from Forecast P&L** (a button beside it, owner 2026-11-10: 「从forecast P&L 那边capture supplier 买的」, 「我想要一键按直接填…额度不够你提醒」, then 「做」). Since 2026-11-10 (second round) it opens per-month ticks. [owner unless tagged]
  - **Why per month** (owner, with a screenshot of the first round's Suppliers table, all unticked, every amount "-": 「有点乱，我如何选这个月哪里有个supplier 要用trade finance?」). The first round's ticks covered the whole year, from a box over the popup (#1290, #1292). That box is gone, and no owner Save had used it.
  - **Hidden until asked** (「可以我按了fill from forecast pnl 才可以勾选吗？不然直接显示会让人误会」). Until the button is pressed, the block is as before: the Drawdown row typed by hand, no supplier shown.
  - **The rows**: one per supplier with a Forecast P&L figure falling due in the twelve months shown. Each month has a tick and the amount due that month by the supplier's own term (`tfForecastDueBySupplier`, `tfTickRows`). The name carries the term. Biggest total first, then by name. Other (new suppliers) is not listed: it names no supplier a lender could pay. [my call on the order and Other]
  - **Source**: figures keyed per supplier under a material, RM or % worked out. A material keyed by its % alone is not split across suppliers (offered; owner: 「到时我会按supplier 来填」).
  - **Start**: the facility's own suppliers (paid through it before, `paidSupplierIds`) start ticked in every month they have an amount (`tfDefaultTicks`). A tick on the name ticks or clears the whole row (`tfToggleRow`). [my call on the start]
  - **Ticks decide the row** (「也会和原本的手动输入对冲」). Once ticked, the whole Drawdown row follows the ticks, greyed: each month the ticked amounts, as far as the limit lets (`planTfFill` over `tfTickedDue`). Typed amounts and ticks never mix in one plan.
  - **Clear ticks** goes back to typing. The amounts typed before this Fill come back, or empty boxes if the plan was already ticked when the popup opened. Cancel still discards everything unsaved. Fill from bills on a ticked plan also goes back to typing, filled from the bills. [my call]
  - **Saved** with the popup's Save: kv `ticks` per month (below). Reopened, the rows and ticks show, and unticking is how to change them (「如果存了，我untick 不就可以了吗？」).
  - **Live in the forecast**: the Cash Flow forecast works a ticked plan out afresh on every load, from today's Forecast P&L figures and the facility as at today, so changed figures move it without another Save. Months before the current one keep what was saved. [my call]
  - **With nothing to tick** (no supplier figure due in the twelve months), the button says so and the row stays typed.
  - **Timing**: each figure goes in the month it falls due by that supplier's own term, as the P&L forecast column pays it. A NET60 purchase in November is drawn in January. Asked by the owner, then 「可以」. A due month before the current one is left out. [owner; my call on the cut-off]
  - **Limit**: the same limit rule as Fill from bills (`planTfFill`, which both buttons now share). Each month's repayments come off first and give the room back; the owner confirmed 「如果我repay 就会加回limit」. [owner]
  - **Reminder**: the months the limit cannot cover are named under the buttons with the amount short ("Over the limit: …"), and the bank pays that part. The note is amber, not red. For a ticked plan it follows the ticks as they change; after Fill from bills, any change by hand clears it. [owner: 额度不够你提醒; my call on the wording and the clearing]
- **Settings** in the block, per facility: tenor in days (default the facility's `tenorDays`) and interest % per draw (default: the facility's last six draws, each one's interest ÷ principal scaled to the tenor, averaged, `defaultTfRateBp`; a plain average was pulled down by the short early draws). Both can be changed. [owner; my call on "last six" and the scaling]
- **This month's cell is the month's whole use**, what is already drawn included, so the Docs forecast can repay only the rest; "Fill from bills" fills it as drawn so far + the bills still due today. The block's Owed and Room rows follow reality the same way. [my call; built in batch (c)]
- **Computed rows**, shown under the input row:
  - Interest (est.) = drawdown × interest %.
  - Repayment = the existing draws' outstanding on their due dates, plus each planned drawdown's principal and interest in the drawdown month + round(tenor ÷ 30) months.
  - Owed at month end.
  - Room left = the limit − owed. A negative room shows red but can still be saved, because this is a forecast. [owner]
- **What the forecast shows** (both forecast columns, the actual statement's way):
  - Drawdown month: Trade Finance "Drawdown — planned" + principal; the interest in Finance Cost on the trade-finance interest account, with the same amount + on Trade Finance. The bank does not move. [owner: 提款那个月银行不减]
  - Repayment month: Trade Finance "Repaid to <lender>" − (principal + interest). [owner: 还款那个月银行才减]
- **A plan meets the real draws** [found by the builder check, 2026-11-09]. A real draw shows up in the trade-finance aging with its own due date (base spec 6.1), and its repayment must not be counted twice:
  - **The plan's own month always shows the plan as keyed**, in both forecast columns, current month and past months alike; the Actual column shows what was really drawn. [owner, 2026-11-09: 「我看的是 forecast 啊？本身应该还是 remain 100k？」]
  - **Repayments in later months, by column** [owner, 2026-11-09: 「我是要对比我实际和预计啊…实际应该是 60k，预计 100k」]:
    - *P&L forecast* is the plan: every planned drawdown repays in full (principal and interest) in its repayment month, whatever was really drawn, so plan and actual can be compared there. Draws made before the facility's first planned month repay on their own due dates; draws made from that month on are the plan coming true and are not added again. [my call on that cut-off]
    - *Docs forecast* follows the real draws: they repay on their own due dates (from today's aging), plus, for a plan of the current month, only the part not drawn yet (plan − the facility's real draws dated this month, floored at zero). A plan of a future month repays in full. A past month's plan adds nothing here, because what was really drawn is in the aging. [my call]
    - *Actual* is what was really drawn and repaid.
  - The popup shows the twelve months from the current month; past plans are kept, not shown, and need no clearing.
  - "Fill from bills" reads today's aging for every month, the current one included, so a bill already paid or drawn since the 1st is not filled again. [my call]
- To roll a draw over, the owner keys a new drawdown in its repayment month. [my call; no separate roll-over control]
- Storage: kv `cashflow_forecast_tf` = `{ facilities: { "<facility account code>": { tenorDays?, rateBp?, ticks?, months: { "YYYY-MM": sen } } } }`. `ticks` (2026-11-10, second round) is `{ "YYYY-MM": [supplier ids] }`; present, even empty, means the plan follows the ticks. The first round's `supplierIds` is no longer read. The PUT is audited and refuses an account that is not a trade-finance source. [my call]
- A repayment month stretches the future months as a keyed amount does, up to fifteen months ahead (twelve keyable months plus a tenor). [my call]

## 6. Monthly P&L: forecast beside actual [owner]

- A Forecast toggle on the Monthly P&L view (`MonthlyPlTab`, `GET /pl-monthly`), off on every load, as on Cash Flow. Shown for the Overall product line only. [owner for the toggle; my call on the rest]
- On: each month has **Actual** and **Forecast** columns. Forecast is that month of the Forecast P&L:
  - Sales on the sales group (the total; the customer rows stay on the Forecast P&L page). [my call]
  - Materials by type, the way the Forecast P&L keys them. The report has one purchase group per account (for example three fabric groups), so with Forecast on, every type gets a row above its purchase groups (one with a single group too, so every type reads the same way), carrying Actual = the sum of its groups and Forecast = the type's figure; the groups keep their actual only. A type forecast with no purchases this year still gets its row. [my call; found by the builder check; built in batch (d)]
  - **A department salary row on the account its wages post to** (the labour map, `GET /labor/departments` → `account`), so each forecast sits beside the actual money. An account line on its own account row. [my call, after the owner's 「这些不是在 COGS 吗？」 was checked]
    - Measured on production 2026-11-09: every department posts to the production salaries account in COGS, the non-production ones included (the forecast page files those under its non-production section, which also counts in COGS, owner 2026-08-29 / 08-31), except one, which posts to the staff salaries account under Operating Expenses. My first answer to the owner said all non-production departments sat under Operating Expenses; that was read off the department bucket, not the posting account, and was wrong.
    - So the forecast matches the page everywhere except that one department, whose forecast moves from COGS to Operating Expenses here.
  - Net profit equals the Forecast P&L page's `np` for that month to the sen. Gross profit equals the page's `gp` plus the forecast of any department whose posting account is outside COGS; Total expenses changes by the same amount. [my call; this is the parity test]
  - A month with no Forecast P&L prints "-".
- **Future months**, as on Cash Flow (「像 cash flow 一样」): with Forecast on, the months after the current one show Forecast only, as far as the Forecast P&L has months and at most twelve months ahead, also past the financial-year end. [owner's words; my call on the cap]
- The Accumulated column gets an Actual and a Forecast part, over the same months (the start of the financial year to the current month), so the two compare like for like; future months are not in it. Forecast cells use the P&L forecast's lavender (section 2, colours). [my call]
- Toggle off: the view is exactly what it is today.

## 7. What must stay true

- Nothing in this document writes to the ledger or to any document.
- The actual columns of Cash Flow and Monthly P&L do not change, toggle on or off.
- With nothing new keyed (no customer cells, no planned drawdowns), the Docs forecast equals today's Forecast column to the sen.
- The Forecast P&L page shows the same figures as before for every month without customer cells.

## 8. Batches [my call]

1. Sales by customer on the Forecast P&L (page, `PUT /forecast`, the sum rule).
2. The P&L forecast column on Cash Flow (engine, statement, page, drill).
3. Trade-finance planned drawdowns (popup block, kv, legs in both forecast columns).
4. Monthly P&L Forecast toggle.

Each batch ships on its own and is verified on production on the read side. Production writes are the owner's (their first Save); until then the write path is marked unverified.

## 9. Left to the builder

Column widths and labels within the finance v2 look, the drill's wording, how the term mixes and the Forecast P&L figures are computed once per request, and the tests for each batch (including a pin that every toggle-off view is unchanged).

## 10. Colours on Cash Flow (2026-12-21) [owner: 「颜色会让人confuse吗？」 → 「好，照这个表改」]

One meaning per colour, replacing the Cash Flow part of the colours above:

- White: Actual. Blue: Upcoming and Docs forecast. Yellow (token `plan`): P&L forecast.
- Grey and bold (token `tot`): this month's Total. It read as Actual on white, though part of it is an estimate.
- Red figures: only Net operation surplus, Cash Surplus and the bank balances when negative. Money out is black in brackets.

Monthly P&L and Monthly Balance Sheet keep the purple forecast (`fc fp`): yellow already marks an estimate on Monthly P&L.
