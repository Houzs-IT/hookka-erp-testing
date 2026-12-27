# Payroll & Worker Portal — Explanation Guide

> **Last verified: 2026-10-07** (branch `feat/worker-home-eff-formula`) — the Home performance tiles bullet (Production Hours / Production Time / Efficiency %), read from `src/pages/worker/index.tsx` and the `/history` handler in `src/api/routes/worker.ts`. Nothing else re-checked.

> **Last verified: 2026-10-01** (branch `feat/dev31-worker-dept-hours`) — the Home / Scan / My Pay bullets about department hours (DEV-31), read from `src/pages/worker/dept-day-card.tsx`, `src/pages/worker/pay.tsx`, `src/api/routes/worker.ts`. Nothing else re-checked.

> **Last verified: 2026-08-14** (branch `docs/docs-vs-code-audit`) — corrected against the
> source by the prose audit; the row(s) touched here are itemised in
> [`docs/DOCS-VS-CODE-AUDIT.md`](DOCS-VS-CODE-AUDIT.md). Only the claims listed there were
> re-verified; the rest of this file still carries its earlier stamp.

> **Last verified: 2026-08-13** against `src/api/routes/payroll.ts`,
> `src/api/routes/payslips.ts`, `src/api/routes/pay-rules.ts`,
> `src/api/routes/payroll-hour-deductions.ts`, `src/api/routes/attendance.ts`,
> `src/api/routes/worker-auth.ts`, `src/api/lib/pay-rules-store.ts`,
> `src/api/lib/efficiency-allowance.ts`, `src/api/lib/geofence.ts`,
> `src/api/lib/punch-autofill.ts`, `src/pages/worker/`, `src/pages/employees.tsx`.
>
> Spot-checks that held: the factory fence that flags but never blocks an off-site punch
> (`geofence.ts`, `DEFAULT_FACTORY_GEOFENCE.radiusM = 150` since 2026-11-23; a punch with NO location is refused); the selfie being
> mandatory to punch (`src/pages/worker/index.tsx:669`); the per-worker day-rate
> divisor coming from `workers.workingDaysPerMonth` rather than a hardcoded 26
> (`src/lib/labor-engine.ts:563-566`, fallback constant `FALLBACK_WORKING_DAYS_PER_MONTH = 26`
> at `:55`. **Corrected 2026-08-14** — this cited `payroll.ts:26`/`:167`/`:212`; that file is
> 205 lines, so `:212` was past EOF, and `payroll.ts` computes no pay at all: its `POST /`
> returns **501** (`payroll.ts:125-139`) and its own header points at `POST /api/payslips`); the efficiency allowance being a flat per-worker
> bonus gated on a per-worker threshold and added **after** `calcStatutory` so it never
> moves EPF/SOCSO/EIS/PCB (`efficiency-allowance.ts`); the printable **Calculation
> Guide** button (`employees.tsx:7470`). Worker-portal pages all exist:
> `index / pay / scan / qc / team / me / issue / login`.
>
> One thing this guide does not cover: `src/pages/worker/qc.tsx`, `team.tsx` and
> `announcement-media.tsx` are live screens with no section here (nine files in
> `src/pages/worker/`, not eight). Not pay-related,
> so nothing below is wrong — only incomplete.

Audience: office staff and anyone explaining pay to workers. Everything here
matches the live engine (and the printable **Calculation Guide** button on the
Payroll tab, which produces a worked-example handout for workers).

---

## 1. The Worker Portal (what workers see on their phone)

Workers log in with their employee PIN at `/worker`. Pages:

### Home — Punch In / Punch Out
- One big **Clock In / Clock Out** button. Punching **requires a selfie**
  (front camera opens automatically; cancelling the camera cancels the punch)
  — this is the anti-buddy-punching control.
- Location is **asked for, never required** (owner 2026-12-27; from 2026-11-23
  until then a punch without one was refused). The phone is asked before every
  punch, with a short wait. A phone that gives none (refused, location off, no
  signal inside the factory) still clocks in and out with the selfie: the punch
  is saved without coordinates, never with an old or made-up position, the worker
  sees one line saying so and how to turn location on, and the office sees
  **No location** with the reason when the phone told it (Attendance, computer
  and phone, with a filter and a count; the daily efficiency report).
  Inside the **150 m** factory fence (was 200 m) → **At factory**; outside →
  **Off-site** (flagged to the office, still not blocked).
- The punch time uses Malaysia time and lands instantly in the office's
  **Attendance** tab (time + location badge + the two selfies) and pre-fills
  the **Working Hours** grid's Punch column.
- After punching in, a **Today's departments** card shows where the worker is
  now (the last department QR scanned, else their own department since
  clock-in) and the hours so far in each department, worked out the same way
  punch-out will save them (pay rules first, then split by scan time). After
  punch-out it shows the saved Working Hours rows instead.
- The performance block (From / To dates) shows three tiles, **Production
  Hours**, **Production Time** and **Efficiency %**, read as a formula: hours
  credited from finished job cards (plus approved extra production time)
  divided by hours logged in production departments. A line under the tiles
  spells it out with the same hours (e.g. 30.8 ÷ 41.8 × 100 = 73.8%). The
  percentage is the office efficiency figure, worked out before the hours are
  rounded, so a calculator on the shown hours can be 0.1% off.

### Scan
- Shop-floor job-card scanning (Fab Cut / Fab Sew stickers). Not pay-related.
- Scanning a **department QR** moves the worker's hours to that department
  from that minute and shows the same Today's departments card.

### My Pay
- **Daily Attendance** lists each day's hours by department under the punch
  times, the same rows the office sees on Working Hours.
- **Month picker** (current month = live estimate; past months = the
  finalised payslip).
- The **estimate** updates in real time as Working Hours are keyed and is
  marked "estimate". It becomes final when the office presses
  **Generate (finalise)** at month-end — the numbers match by design because
  both run the same engine.
- Lines shown (tappable lines expand to the exact days):
  - **Full salary** — the worker's monthly salary (effective-dated if a raise
    happened mid-month).
  - **Absent · Nd** — tap to see WHICH days; each confirmed absent working
    day deducts salary ÷ 26.
  - **Late / short hours** — tap to see which days and how many hours were
    docked (after the same-day OT offset).
  - **Basic** — full salary minus absence and late/short.
  - **Overtime · Nh** — tap to see the OT days; weekday 1.5×, Sunday 1.5× (2× before 2026-12-11),
    public holiday 1.5× (3× before 2026-12-25).
  - **Efficiency allowance** — the flat bonus when the month's cumulative
    efficiency reaches the worker's target (otherwise RM0).
  - **Leadership allowance** *(added 2026-09, migration 0233, DEV-06)* — a flat
    per-worker bonus with **no efficiency/performance threshold**, pro-rated by
    attendance using the same `worked / workingDays` formula as the efficiency
    allowance (`src/api/lib/leadership-allowance.ts`,
    `resolveLeadershipAllowanceSen`). On the payslip / My Pay it is summed into
    the same "Allowance" line as the efficiency allowance rather than shown as
    a separate row.
  - **Gross** — basic + OT + allowance (efficiency + leadership combined).
    Statutory deductions (EPF/SOCSO/EIS) then produce net pay on the payslip.

---

## 2. The pay rules (one page)

| Rule | Value |
|---|---|
| Shift | 08:00–18:00, 1 h unpaid lunch = **9 h standard day**, Mon–Sat |
| Late grace | First 10 minutes forgiven |
| Lateness rounding | Rounds **UP** in 15-min blocks (08:11 → 15 min late) |
| Day rate (unified) | Salary ÷ **26** — the same fixed divisor every month, for every money rule below |
| Hour rate (unified) | Day rate ÷ **(the worker's daily hours + 1 h lunch)** — 9 h day → ÷10, 8 h → ÷9, 7.5 h → ÷8.5. ONE hourly rate for lateness, short hours and the OT base |
| Late/short rate | = the hour rate |
| OT window | After 18:00 only, 15-min blocks (must fill a block: 16–29 → 15) |
| OT base rate | = the hour rate |
| OT multipliers | Weekday 1.5× (per-worker) · **Sunday 1.5× from 2026-12-11 (2× before)** · **Public holiday 1.5× from 2026-12-25 (3× before)** (whole day counts as OT on Sun/PH) |
| OT offsets lateness | Same-day OT covers the late/short gap 1:1 first; only the remainder is docked |
| Sunday / public holiday | No automatic late / short dock at all: every hour is OT, there is no standard day to fall short of (BUG-2026-12-25-093447). Marking a date as a holiday later takes back the automatic docks of that date |
| Absence | − salary ÷ 26 per confirmed absent working day; a blank day is "Pending" for 2 working days before it becomes an absence; backfilling the hours removes it automatically |
| Join / resign mid-month | No proration — working days not worked (before joining or after the last day) simply count as absences at the ÷26 day rate (e.g. RM4,000: each missed working day deducts RM153.85) |
| Efficiency allowance | Flat per-worker amount, paid only when monthly cumulative efficiency ≥ the worker's target; no proration |
| Leadership allowance | Flat per-worker amount, **no threshold** — always pays, pro-rated by `worked / workingDays` (migration 0233, DEV-06) |
| Statutory | EPF 11% / 13%, SOCSO ~RM7.45 / 26.15, EIS ~RM3.90 / 3.90 — per-worker toggle |

Maintained where:
- **Public holidays** → the Public Holidays panel (drives holiday OT and
  working-day counts).
- **Salary (with effective date), OT multiplier, hours/day, statutory
  toggles, efficiency allowance, leadership allowance** → Employee Master.
- **Shift times, lunch, late grace/blocks, the fallback hour divisor, Sunday /
  holiday multipliers, absence grace, statutory rates** → the **Pay Rules
  panel** on the Payroll tab. Changes are scheduled with an effective date
  (history is kept; past months keep the rules that were in force).
- The ÷26 day-rate divisor (Employee Master "working days per month"), the
  daily hours that set the hour divisor (Employee Master "hours/day" + lunch)
  and the weekday OT multiplier are all per-worker — everything else above is
  engine-locked (tested).

---

## 3. The office side (how the three screens relate)

- **Working Hours** — the source of truth for hours. Punches pre-fill the
  Punch column and auto-compute Hours via the same rules (lunch deducted,
  late rounded, OT blocks). On punch-out the day's rows are **auto-created**:
  department defaults to the worker's own; a worker helping elsewhere scans
  that department's QR (print them from Department Labor → "Dept QR Codes")
  and the day splits by time per department; category follows the job cards
  that department actually worked. Auto rows carry an "Auto from punch" note
  and stay fully editable — office-keyed rows are never overwritten.
- **Payroll** — the month's pay per worker (estimate mid-month, locked by
  Generate). Columns include the day-typed OT split and the Allowance column;
  expanding a row shows the OT calculation, statutory, pay summary, and the
  exact absent / OT / late days.
- **Labor Cost & Department Labor** — the cost view. Totals always reconcile
  to the same Total Payroll Cost; absence/OT/late/allowance differences are
  attributed to each worker's department line.
- Flow at month-end: key/verify Working Hours → resolve the Under-recorded
  list (Keep pay / Deduct) → **Generate (finalise)** → reconcile (the badge
  shows "Reconciled · 0 difference").

---

## 4. Printable handout

The **Calculation Guide** button on the Payroll tab prints the
worked-example version of this document (RM2,050 / June example for every
rule) — hand that to workers who want the arithmetic.
