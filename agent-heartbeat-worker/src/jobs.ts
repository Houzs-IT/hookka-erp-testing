// The ERP's timed jobs that need to run on time, and which of them are due at a
// given 5-minute tick. All times are UTC. index.ts sends them.

export interface Job {
  name: string;
  path: string;
  // Which worker secret goes in which header.
  secret: "cron" | "push";
  body: string;
  due(hour: number, minute: number): boolean;
}

const everyTick = () => true;
const quarterly = (_hour: number, minute: number) => minute % 15 === 0;
const halfHourly = (_hour: number, minute: number) => minute % 30 === 0;
const at = (...times: string[]) => (hour: number, minute: number) =>
  times.includes(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);

function job(name: string, path: string, due: Job["due"], body = "{}", secret: Job["secret"] = "cron"): Job {
  return { name, path, due, body, secret };
}

export const JOBS: readonly Job[] = [
  job("waiting mails", "/api/internal/process-email-outbox", everyTick),
  job("health report", "/api/internal/health-hub-report", everyTick),
  job("scan queue", "/api/internal/scan-queue-sweep", quarterly),
  job("audit replay", "/api/internal/replay-audit-dlq", halfHourly),
  job("daily reports", "/api/internal/reports/due-trigger", quarterly),
  // 00:30 and 02:00 in Malaysia.
  job("automatic clock-out", "/api/internal/auto-clockout", at("16:30", "18:00")),
  // 12:00 and 16:00 in Malaysia.
  job("quality checks", "/api/qc-pending/trigger", at("04:00", "08:00")),
  // 08:00 and 18:00 in Malaysia.
  job("clock-in reminder", "/api/push/clock-reminder", at("00:00"), '{"kind":"IN"}', "push"),
  job("clock-out reminder", "/api/push/clock-reminder", at("10:00"), '{"kind":"OUT"}', "push"),
];

/** The jobs of the tick scheduled for `date`; none off the 5-minute marks. */
export function jobsDueAt(date: Date): Job[] {
  const minute = date.getUTCMinutes();
  if (minute % 5 !== 0) return [];
  return JOBS.filter((j) => j.due(date.getUTCHours(), minute));
}
