// Identity numbers, pay and bank details of a worker go out only to somebody who
// does payroll or keeps the employee record. For everybody else the field is left
// out of the answer, and `payHidden` tells the page to say so.
import type { Context } from "hono";
import type { Env } from "../worker";
import { hasPermission } from "./rbac";

export const WORKER_PRIVATE_FIELDS: ReadonlySet<string> = new Set([
  "icNumber", "passportNumber", "basicSalarySen", "dailyRateSen",
  "efficiencyAllowanceSen", "leadershipAllowanceSen", "bankName", "bankAccount",
]);

export async function maySeeWorkerPrivate(c: Context<Env>): Promise<boolean> {
  return (
    (await hasPermission(c, "payroll", "read")) ||
    (await hasPermission(c, "payslips", "read")) ||
    (await hasPermission(c, "workers", "update"))
  );
}

export function withoutPrivate<T extends object>(record: T): Partial<T> & { payHidden: true } {
  const kept = Object.fromEntries(Object.entries(record).filter(([k]) => !WORKER_PRIVATE_FIELDS.has(k)));
  return { ...(kept as Partial<T>), payHidden: true };
}
