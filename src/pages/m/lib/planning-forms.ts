// ===========================================================================
// Planning (mobile) — the two forms: lead times of one category, and one due
// date for many orders. The saves are src/lib/planning-actions.ts, the ones the
// computer's Planning page uses.
// ===========================================================================
import { humanizeError } from "@/lib/humanize-error";
import { dueDatePatches, saveDueDates, saveLeadTimes, type LeadTimeSave } from "@/lib/planning-actions";
import type { FormSpec, FormValues } from "../config/form-types";
import { PLAN_DEPARTMENTS, type PlanOrder } from "./planning-capacity";
import { HOOKKA_DD_CODE, HOOKKA_DD_LABEL, type LeadView } from "./planning-leadtimes";
import { todayLocal } from "./planning-schedule";

type Cat = "BEDFRAME" | "SOFA";
const attempt = async (work: () => Promise<void>) => {
  try {
    await work();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: humanizeError(err) };
  }
};

/** Only the days that were changed: the others keep their own history and their own planned changes. */
export function changedLeadTimes(view: Pick<LeadView, "rows" | "buffer">, cat: Cat, v: FormValues): LeadTimeSave | null {
  const days: Record<string, number> = {};
  for (const r of view.rows) if (Number(v[r.code]) !== r.days) days[r.code] = Math.round(Number(v[r.code]));
  const buffer = Number(v[HOOKKA_DD_CODE]) !== view.buffer ? Math.round(Number(v[HOOKKA_DD_CODE])) : null;
  if (Object.keys(days).length === 0 && buffer === null) return null;
  return {
    ...(Object.keys(days).length > 0 ? { [cat]: days } : {}),
    ...(buffer === null ? {} : { hookkaDDBuffer: { [cat]: buffer } }),
  };
}

export function leadTimesSpec(view: LeadView, cat: Cat): FormSpec {
  const codes = [...view.rows.map((r) => r.code), HOOKKA_DD_CODE];
  return {
    title: `Lead times · ${cat === "SOFA" ? "Sofa" : "Bedframe"}`,
    note: "A later date plans the change: orders confirmed from that day on use the new days. Dates already given do not move until Recalculate.",
    fields: [
      ...view.rows.map((r) => ({ name: r.code, label: `${r.dept} (days)`, kind: "number" as const, whole: true })),
      { name: HOOKKA_DD_CODE, label: `${HOOKKA_DD_LABEL} (days before the customer date)`, kind: "number", whole: true },
      { name: "effectiveFrom", label: "Effective from", kind: "date", required: true },
      { name: "notes", label: "Notes", kind: "textarea", placeholder: "Why it changes" },
    ],
    initial: { ...Object.fromEntries(view.rows.map((r) => [r.code, r.days])), [HOOKKA_DD_CODE]: view.buffer, effectiveFrom: todayLocal(), notes: "" },
    validate: (v) => {
      const bad = codes.find((c) => v[c] === "" || v[c] == null || !Number.isFinite(Number(v[c])) || Number(v[c]) < 0);
      if (bad) return `${view.rows.find((r) => r.code === bad)?.dept ?? HOOKKA_DD_LABEL}: type 0 or more days.`;
      return changedLeadTimes(view, cat, v) ? null : "Nothing was changed.";
    },
    submit: (v) => attempt(() => saveLeadTimes(changedLeadTimes(view, cat, v) ?? {}, String(v.effectiveFrom), String(v.notes ?? "").trim())),
  };
}

export function dueDateSpec(orders: PlanOrder[], onDone: (text: string, partly: boolean) => void): FormSpec {
  const of = `${orders.length} order${orders.length === 1 ? "" : "s"}`;
  const scope = (dept: string) => (dept === "ALL" ? "all departments" : PLAN_DEPARTMENTS.find((d) => d.code === dept)?.name ?? dept);
  return {
    title: `Due date · ${of}`,
    note: "Sets the due date of the chosen department's job cards. Leave the date empty to clear it. The status does not change.",
    fields: [
      { name: "dept", label: "Department", kind: "select", required: true, options: [{ value: "ALL", label: "All departments" }, ...PLAN_DEPARTMENTS.map((d) => ({ value: d.code, label: d.name }))] },
      { name: "date", label: "Due date", kind: "date" },
    ],
    initial: { dept: "", date: "" },
    validate: (v) => (v.dept && dueDatePatches(orders, String(v.dept), "").length === 0 ? `The selected orders have no job cards in ${scope(String(v.dept))}.` : null),
    submit: (v) =>
      attempt(async () => {
        const date = String(v.date ?? "");
        const patches = dueDatePatches(orders, String(v.dept), date);
        const { failed } = await saveDueDates(patches);
        if (failed.length > 0) onDone(`${failed.length} of ${patches.length} job cards were not saved. ${humanizeError(failed[0].error ?? "")}`, true);
        else onDone(`${date ? "Set due date" : "Cleared due date"} (${scope(String(v.dept))}) on ${of}.`, false);
      }),
  };
}
