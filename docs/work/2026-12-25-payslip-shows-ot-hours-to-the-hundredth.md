## 🔵 Payslip shows OT hours to the hundredth (owner 2026-12-25)

He asked why the worker's phone and the payslip show different hours. One calculation now feeds both, but a stored payslip keeps its OT hours as whole numbers.

- [ ] `payslips.ot_weekday_hours`, `ot_sunday_hours`, `ot_ph_hours` become numeric (two decimals) through the runtime self-apply, and `Number(...)` at every reader (they come back as text)
- [ ] The payslip PDF, the office payslip, the payroll export and My Pay print them with `fmtHours`
- [ ] Payslips already stored: hours worked out again from `working_hour_entries`; no amount changes
