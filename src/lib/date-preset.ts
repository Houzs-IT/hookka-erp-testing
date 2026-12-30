// The "This Month / Last Month / This Year" buttons of the order lists. Built
// from the Malaysia date as text: a local midnight sent through toISOString()
// is the day before in UTC+8, so every range started and ended one day early.
import { monthRange } from "./invoice-price-summary";
import { todayYmdMY } from "./utils";

export type DatePreset = "this-month" | "last-month" | "this-year";

export function datePresetRange(preset: DatePreset, today: string = todayYmdMY()): { from: string; to: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (preset === "this-year") return { from: `${year}-01-01`, to: `${year}-12-31` };
  if (preset === "this-month") return monthRange(today.slice(0, 7));
  return monthRange(month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`);
}
