# KPIs for factory employees, by department

> **Last verified: 2026-12-02** on branch `feat/worker-kpi` (to main).

Branch `feat/worker-kpi`, 2026-12-01. **Needs the owner's approval before merge.**

## What and why

The owner (2026-12-01): 「类似 chee 的 KPI 我要 set 给员工也是啊 根据部门」. KPIs like the
office ones (Chee's) are now set for factory employees (the `workers` table) too, organised
by department.

**Admin side only.** Super Admin sets and views worker KPIs on the existing KPI page
(`/kpi`). The worker portal gets **no** KPI view: 「worker portal 不需要多 KPI, 他们的就是
allowance 已经有了」. Every new route is `requireSuperAdmin`; nothing is reachable with a
worker PIN token.

## What Super Admin sees

| Where | What changed |
| --- | --- |
| Card tab, person dropdown | Office accounts under "Office accounts", then active workers under "Factory · Upholstery", "Factory · Fabric Sewing", ... |
| Library, assign panel ("Who carries them") | One list: **Office accounts** first (unchanged), then each department as "Factory · Fabric Sewing" with a **Whole department** row (one click: everyone in it now and anyone who joins) and its workers underneath. A search box narrows the list. A line says "Applies to N people now, including all of X and anyone who joins later". Any KPI can go to a worker, including **Department efficiency with a department scope**, exactly as for Chee. Workers are not filtered by position (a leader such as ANN, "Operator Leader", is listed). |
| Library, KPI chips | Department chip "All of Upholstery · 4 workers (excluded: Eko)", worker chip "Ahmad Faiz · Upholstery". The × removes as before. |
| Library list | The four worker KPIs sit under a "Factory employees" heading. They show no company figure ("Per worker: open a worker's card"). |
| People tab | A second table, "Factory employees", every active worker grouped by department, with KPI count, last month and score. The office table is unchanged. |
| A worker's card | The same card as Chee's (same lines, same "Set bonus & bands", same "Earns this month RM X"), plus one line under it: **"After attendance (24 of 26 days): RM Y — paid in Allowance"** (from the month's payslip; before the payslip exists it says the amount is worked out then). Department lines carry a "from Fabric Sewing" badge and a **Remove for this worker** link (per-worker exclusion). Office cards are unchanged. |

Screenshots: `docs/screenshots/worker-kpi/`, `desktop-*` at 1366 px and `phone-*` at 390 px,
normal viewport captures on the local dev server. The API answers come from the real KPI routes
over an in-memory demo DB (no database), using the owner's own case:
1 Library "Who carries them" with ANN ticked under Factory · Fabric Sewing and Department
efficiency scoped to Fabric Sewing, 2 People factory table, 3 ANN's card (RM 300, after attendance
24 of 26 days RM 276.92), 4 Chee's card unchanged (85.7 → 50% band → RM 100), 5 ANN's My Pay with
the KPI allowance next to her efficiency allowance, 6 ANN's payslip (KPI allowance RM 276.92,
Allowance RM 138.46). Re-create with `scripts/demo/worker-kpi-fixtures.mjs` then
`scripts/demo/worker-kpi-screens.mjs` (headers in each file).

## Identity design: who a KPI row is about

The KPI tables were keyed by `user_id` alone (unique indexes on it, `ON CONFLICT (userId, …)`,
and `kpi_user_settings.user_id` is the primary key). Instead of renaming that column or adding
a second key, the subject is carried **in the existing id**:

| Stored `user_id` | Means |
| --- | --- |
| `<users.id>` | an office account, exactly as before |
| `worker:<workers.id>` | a factory employee |
| `dept:<CODE>` | every active worker of that department (assignments only) |

Why this is the least risky choice:

- **No column is renamed or added, no index changes, no migration.** Every existing office row
  reads exactly as it did. Nothing new needs the runtime self-apply.
- A `users.id` never starts with `worker:` or `dept:`, so the three cannot collide in the
  shared unique indexes.
- `GET /api/kpi/me` takes the id off the session (always a plain `users.id`) and calls
  `buildCard` without a worker, so it cannot resolve to a worker or department. It is unchanged.
- The rating, payout, checklist and assignment routes already take an id, so they work for a
  worker unchanged; `rejectBadSubject` refuses a worker / department id that does not resolve.

Office behaviour is byte-for-byte unchanged: a one-off check ran `main`'s `kpi.ts` and this
branch's side by side over the same fixture DB; `/me`, `/users/:id`, `/people`,
`/assignments/:id` and the Library's office rows were deep-equal. The regression test in
`tests/kpi-worker-subjects.test.mjs` pins the office card's exact keys and values and that
the office path never queries `workers`.

**Org scope.** `workers` has no `org_id` (migration 0087 left it single-org), so workers belong
to the default org (`hookka`). Worker and department subjects are offered only there; any other
org sees no workers and is refused on write. Every KPI row is still stamped with and read by
`org_id`.

## Department assignment: a live rule, not a copy

Chosen: **department-level assignment** (`dept:<CODE>` row) over a one-off bulk copy.

- It applies to every current active worker of the department **and anyone who joins later**,
  with no re-assigning. Changing the department's target or weight is one edit.
- A worker's **own row wins** for that KPI: a different target / weight / scope is an override;
  an **inactive** own row excludes that one worker (the card's "Remove for this worker", or ×
  on a worker chip). To bring an excluded worker back, assign the KPI to them individually.
- Taking the department off (× on its chip) stops it for everyone in it; workers with their own
  active row keep theirs.
- A worker who moves department picks up the new department's KPIs and drops the old ones.
- A month already locked in `kpi_periods` (an office mechanism; nothing writes it for workers) is
  served as stored, as before.

Merge rule: `mergeWorkerAssignments` in `src/api/lib/kpi-subjects.ts`.

## The four worker KPIs and where each number comes from

All four are `workerOnly` in `src/api/lib/kpi-catalog.ts` (the assign route refuses them for an
office account; if one ever reaches an office card it shows "Measured for factory employees
only" and scores nothing). Actuals: `src/api/lib/kpi-worker-metrics.ts`. The existing
Production time efficiency and Department efficiency (team figures) can also be assigned to
workers.

| KPI | Data source | Scoring |
| --- | --- | --- |
| **Personal production efficiency** (`worker_efficiency`) | `computeMonthlyEfficiencyByWorker` — the SAME per-worker figure the efficiency allowance pays on: completed / transferred `job_cards` standard minutes credited to the worker (split between two PICs) + approved extra production time, over their production-department `working_hour_entries` hours. Helpers get no figure (allowance rule). | Own bands (not the straight line Production time efficiency uses): 100% → 100, 80% → 60, 75% or less → 0. Drill: Monthly Operations edition. |
| **Attendance and punctuality** (`worker_attendance`) | `attendance_records` (the worker's clock-ins). Working days = Mon–Sat minus `kv_config.public_holidays`, inside the worker's join / resign dates, up to yesterday for a running month. Approved `leaves` and rows with a leave / holiday status are left out. On time = clock-in ≤ 08:15 (08:00 + the payroll's 15-minute grace); late = after; absent = no clock-in. | On-time days ÷ working days, against the target (default 100%: 95% → 95). |
| **Quality: no rework, no penalties** (`worker_quality`) | WIP `qc_inspections` (subject `JOB_CARD`, status COMPLETED, result FAIL, finished in the month) on job cards where the worker is PIC 1 or 2, plus `worker_penalties` in APPROVED status dated in the month with a line for the worker. | 100 − 20 per incident (5+ → 0). No job cards and no incidents → no figure, not a free 100. |
| **Supervisor rating** (`worker_supervisor_rating`) | Manual: Super Admin enters the supervisor's score (0–100) with a required reason on the worker's card, stored in `kpi_manual_ratings` like the office rating. Not yet rated → "not yet rated", never 0. | The score itself. Rating bands are published on the KPI. |

No manual fallback was needed for attendance or quality: the data already exists.

Payout and bonus bands are the office mechanism unchanged (`kpi_user_settings` keyed by
`worker:<id>`, integer sen, pot × band % or flat amount per rung).

## KPI payout on the payslip: automatic, like the efficiency allowance

Owner 2026-12-02: 「不要 settle，跟效率 allowance 一样自动」 and 「我做给 chee 的 我也要做给 ann」.
There is **no settle step**. A worker's KPI pay is worked out every time a payslip is made, exactly
where the efficiency allowance is worked out:

1. **Amount before attendance** = the worker's bonus settings (their own, else their department's
   "Department bonus") × the band their month score reaches. This is the card's
   "Earns this month" figure (`workerKpiPayoutsForPayroll` in `kpi.ts`).
2. **After attendance** = that × (working days − absent days) ÷ working days, with the payslip's own
   `workingDaysPerMonth` and `absentDays`, the efficiency allowance's rule
   (`prorateKpiPayoutSen` in `kpi-allowance.ts`).
3. It goes into the payslip's **Allowance** bucket, added to gross **after** `calcStatutory`, so
   EPF / SOCSO / EIS / PCB never move. The efficiency allowance keeps paying beside it (no dedupe).
4. It is derived each time, never added to a previous figure, so regenerating a payslip pays it
   once. `payslips.kpi_allowance_sen` (self-applied) keeps the KPI share for the screens that show
   it as its own line.
5. **The running month**: the admin card shows the live score and payout; the projected payslip
   estimate includes it; the worker portal's My Pay shows a **"KPI allowance"** row in the live
   estimate (not pro-rated until the payslip is made, like the efficiency allowance). The worker
   portal shows no KPI card.
6. Workers only: payroll passes workers, never office accounts. Office cards are unchanged.

**Owner's example (a named test):** ANN, EMP-004, Fabric Sewing, assigned Department efficiency
(scope Fabric Sewing), target 100%, bonus RM 300. Fabric Sewing's month efficiency ≥ 100% → score
100 → 90+ band → RM 300. She worked 24 of 26 days → RM 300 × 24 ÷ 26 = **RM 276.92** in her
payslip Allowance. Her efficiency allowance (RM 150 at 100%) still pays as before.

### Where it shows

| Place | What |
| --- | --- |
| `payslips.kpi_allowance_sen` | the KPI share inside `allowances_sen` (`ADD COLUMN IF NOT EXISTS`, awaited before the INSERT), like piece wages |
| Payroll (desktop), expanded row | "KPI allowance" line; "Allowances" shows the rest |
| Printed payslip (office print and worker phone) | "KPI allowance" earnings row; "Allowance" shows the rest |
| Office phone payslip detail | "KPI allowance" row |
| Worker portal | live estimate: "KPI allowance" row when earned; finished months: from the stored payslip |
| Labour cost projection | includes it, pro-rated the same way |

Code: `src/api/lib/kpi-allowance.ts` (`prorateKpiPayoutSen`, `ensureKpiAllowanceColumn`),
`workerKpiPayoutsForPayroll` in `src/api/routes/kpi.ts`. Tests:
`tests/kpi-allowance-payslip.test.mjs` (includes the ANN example).

## API (all Super Admin)

| Route | Purpose |
| --- | --- |
| `GET /api/kpi/workers` | active workers (`id` = `worker:<id>`, department, group label) + departments with active head count |
| `GET /api/kpi/workers/:id` | one worker's card (`:id` with or without the `worker:` prefix) |
| `GET /api/kpi/people/workers?period=` | every active worker's score, by department (separate from `/people` so the office list is unchanged and loads first) |
| `PUT /api/kpi/kpi/:kpiKey/assignees` | now also accepts `worker:<id>` and `dept:<CODE>`; returns `appliesTo` when a department is in the body |
| `PUT /api/kpi/payout/dept:<CODE>` | a department's bonus & bands, inherited by its workers who have none of their own |

## Limitations (read before relying on it)

1. **Attendance uses the fixed 08:00 start and 15-minute grace** (`HOOKKA_ATTENDANCE`), not the
   effective-dated pay rules, and does not know per-worker shifts. A worker on a different shift
   would read late.
2. **Absent = no clock-in on a working day.** A day off that was agreed but never entered as
   leave counts as absent. The card lists the counts so it can be challenged.
3. **QC attribution reads the job card's PICs at the time the card is viewed.** A QC fail resets
   the job card; if it is re-done by someone else and the PIC fields change, the fail follows the
   new PIC. WIP QC on job cards may also be sparse, so most quality incidents may come from
   penalties.
4. **Attendance and quality have no "See the list" drill-down** (no page filters attendance or
   QC to one worker and one month yet); the line spells out the counted rows instead. The guard
   test in `tests/kpi-module.test.mjs` exempts them with this reason.
5. **The People factory table builds one card per worker who carries a KPI.** Month-wide reads
   are shared per request, but each worker still costs a few queries; with dozens of workers it
   is slower than the office table (it loads separately for that reason).
6. **Workers are default-org only** (no `org_id` on `workers`).
7. The quality penalty (20 points per incident) is fixed in the catalogue, not editable from the
   Library.
8. **The KPI allowance is treated as non-statutory, by the owner's decision**, the same way the
   efficiency allowance is. Whether a performance bonus should attract EPF / PCB is a payroll
   compliance question for the owner and the accountant; the code follows the instruction.
9. The KPI pay follows the card at the moment the payslip is generated. A rating or target changed
   after an APPROVED payslip does not change that payslip; regenerating a DRAFT picks it up.
10. Not verified against the live database: the screenshots use demo data through the real route
   code. After merge and deploy, check one real worker's card (attendance counts against the
   Attendance page, efficiency against the allowance figure) before paying on it.

The screenshots this page refers to are not kept in the repository. Make them again with
`scripts/demo/worker-kpi-fixtures.mjs`, then `scripts/demo/worker-kpi-screens.mjs`.
