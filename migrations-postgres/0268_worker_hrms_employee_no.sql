-- The worker's employee number in Houzs HRMS (HK0001 / HKFW0001), which differs from
-- workers.emp_no (EMP-001 / OSC-001). The clock-record push to HRMS sends this number;
-- a worker without it is not sent. Self-applied at runtime by
-- src/api/lib/ensure-hrms-columns.ts, since migrations are inert on deploy.
ALTER TABLE workers ADD COLUMN IF NOT EXISTS hrms_employee_no TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_hrms_employee_no
  ON workers (upper(hrms_employee_no)) WHERE hrms_employee_no IS NOT NULL;
