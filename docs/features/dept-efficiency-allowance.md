# Department efficiency allowance (workers)

> **Last verified: 2026-12-01** on branch `feat/dept-efficiency-allowance` (to main).

Branch `feat/dept-efficiency-allowance`, 2026-12-01. **Needs the owner's approval before merge.**

## Why

The owner confirmed the existing per-worker **efficiency allowance** (Employees page "Eff. Allowance" /
"Eff. Threshold %") is what he wants for a worker's **own** efficiency. The one gap:
「他还有一个 department 效率的，类似 Chee 的，我 set 不到给他」 — Chee (office) is scored on her
department's efficiency through the KPI `department_efficiency`; a factory worker had no way to be
paid on their department's efficiency.

This adds a **department efficiency allowance** that mirrors the efficiency allowance exactly.
No KPI page, no settle step. (The broader worker-KPI PR #1675 is parked.)

## What it does

| | Efficiency allowance (existing) | Department efficiency allowance (new) |
| --- | --- | --- |
| Fields on the worker | Eff. Allowance (RM), Eff. Threshold % | **Dept Eff. Allowance (RM)**, **Dept Eff. Threshold %** |
| Figure compared | the worker's own month efficiency | the worker's **home department's** month efficiency (`departmentCode` on the worker record) |
| Pays | flat amount if figure ≥ threshold, else 0 | same |
| Off | 0 / 0 | 0 / 0 (every worker starts here) |
| Proration | × (working days − absent days) ÷ working days, the payslip's own absence count | same (it runs the same function) |
| Payslip | inside the "Allowance" line, added to gross after statutory | same bucket |
| Statutory | EPF / SOCSO / EIS / PCB unchanged | unchanged |

**The department figure** is the same one-decimal number as Chee's KPI `department_efficiency`, i.e.
Dashboard Experimental > People > Efficiency for that department and month: every worker whose home
department it is, the month's production time divided by clocked time (`loadMonthPerfDays` +
`poolEfficiencyPct`, the code the dashboard and the KPI already run). A test holds the two to the same
value on the same data.

**Helpers (杂工).** A helper is a member of their home department, the same way
`department_efficiency` counts membership (the figure itself leaves helpers' minutes out, owner
2026-11-11). The department allowance is a team bonus on that figure, so a helper who has it set is
paid it like everyone else in the department. Only the **personal** efficiency allowance excludes
helpers, because they have no personal efficiency.

## Where it shows

- **Employees page → Employee Master**: two new columns (hidden by default, under the column picker,
  next to Eff. Allowance / Eff. Threshold %) and two fields in the employee drawer. Same validation as
  the efficiency allowance: amount ≥ 0, threshold 0–100, on the form and on the server.
- **Phone Employees form**: the two fields; the worker detail shows "RM X at Y%".
- **Payslips** (projected estimate and generated): part of the "Allowance" figure, computed
  automatically on generate / regenerate like the efficiency allowance. The Payroll grid column
  tooltip now reads "Efficiency + leadership + department efficiency allowance combined".
- **Worker portal, running month**: a "Department efficiency allowance" row in the live estimate,
  shown only when the worker earns it (so nobody else's breakdown changes). Finished months show the
  combined "Allowance" from the stored payslip, as before.
- **Labour cost projection**: included, like the other allowances.

**Bulk set by department: not built.** The Employees grid has no bulk edit (only bulk PIN
generation), so the fields are set per worker in the drawer, like the efficiency allowance. A
"apply to every worker in this department" action can be added if the owner wants it.

## Data and code

- Columns `workers.dept_efficiency_allowance_sen INTEGER NOT NULL DEFAULT 0`,
  `workers.dept_efficiency_threshold_pct DOUBLE PRECISION NOT NULL DEFAULT 0`, self-applied
  (`ADD COLUMN IF NOT EXISTS`) in `src/api/lib/payment-columns.ts`, which every path awaits before
  reading or writing them (workers CRUD, both payslip paths, labour projection, worker portal).
  camelCase SQL names are in `column-rename-map.json`.
- `src/api/lib/dept-efficiency-allowance.ts`: `loadDeptEfficiencyByCode`,
  `resolveDeptEfficiencyAllowanceSen`; `src/api/lib/dept-allowance-config.ts`: reading the two fields.
- The department figures are only loaded when at least one worker has the allowance set, so payroll
  does no extra work, and a worker with 0 / 0 gets exactly the payslip they got before.
- Tests: `tests/dept-efficiency-allowance.test.mjs`.

## Screenshots

`docs/screenshots/dept-efficiency-allowance/` (local dev server, made-up demo data answered by a mock
`/api`, no database; `scripts/demo/dept-eff-allowance-screens.mjs`), each at 1366 px (`desktop-*`)
and 390 px (`phone-*`): 1 Employee Master columns, 2 employee drawer fields, 3 worker portal live
estimate with the "Department efficiency allowance" row, 4 printed payslip (the allowance is inside
the "Allowance" line: RM 100 efficiency + RM 150 department = RM 250).

## Limitations

1. **Not checked against live data.** After deploy, set it for one worker, regenerate a DRAFT
   payslip and compare the department figure with Dashboard Experimental for that department and
   month.
2. The department is the worker's **home** department at payslip time. A worker who moved
   department mid-month is judged on the department they are in when the payslip is generated.
3. Like the efficiency allowance, the running month's estimate in the worker portal is the
   department's figure so far and is not pro-rated until the office generates the payslip.
4. It is a separate allowance, not a replacement: a worker can earn both the personal efficiency
   allowance and the department one.
5. Non-statutory treatment follows the efficiency allowance, as instructed. Whether a performance
   bonus should attract EPF / PCB is a question for the accountant.
