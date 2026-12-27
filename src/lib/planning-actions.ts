// ===========================================================================
// Planning: the saves of the Planning page, used by the computer page and by
// the phone screen, so both send the same thing and read the answer the same
// way. Every function throws an Error whose message can be shown as it is.
// ===========================================================================
import { serverWords } from "./humanize-error";

type Answer = { success?: boolean; error?: string; missingPermission?: string } & Record<string, unknown>;

async function send<T extends Answer>(url: string, method: "POST" | "PUT" | "DELETE", body?: unknown, what = ""): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await res.json().catch(() => null)) as T | null;
  if (!res.ok || !j || j.success === false) throw new Error(serverWords(j?.error, res.status, what));
  return j;
}

// ── Schedule proposals ──────────────────────────────────────────────────────
export type GenerateResult = { proposed?: number; unscheduled?: number; overdue?: number; superseded?: number };

export async function generateProposals(): Promise<GenerateResult> {
  return (await send<Answer & { data?: GenerateResult }>("/api/planning/proposals/generate", "POST")).data ?? {};
}

export function generatedWords(d: GenerateResult): string {
  return (
    `Generated ${d.proposed ?? 0} proposal${(d.proposed ?? 0) === 1 ? "" : "s"} ` +
    `(${d.unscheduled ?? 0} unscheduled · ${d.overdue ?? 0} overdue · ${d.superseded ?? 0} superseded).`
  );
}

// The API caps each request at 500 ids (one UPDATE per proposal — an
// unbounded batch is what killed the Worker mid-apply on 2026-07-16). Sending
// the whole selection in one call therefore used to apply the first 500 and
// silently drop the rest, so "select all -> Approve" reported success while
// leaving a backlog behind. Chunk below the cap and loop until every selected
// proposal has actually been decided.
export const DECIDE_CHUNK = 200;

/** Approves or rejects every proposal given; returns how many the server decided. */
export async function decideProposals(action: "approve" | "reject", ids: string[]): Promise<number> {
  let done = 0;
  for (let i = 0; i < ids.length; i += DECIDE_CHUNK) {
    const chunk = ids.slice(i, i + DECIDE_CHUNK);
    const j = await send<Answer & { data?: { approved?: number; rejected?: number; dropped?: number } }>(
      `/api/planning/proposals/${action}`,
      "POST",
      { ids: chunk },
    );
    // Should be impossible now that chunks sit below the cap — surface it
    // rather than let a silent truncation creep back in.
    if ((j.data?.dropped ?? 0) > 0) {
      throw new Error(`Only ${chunk.length - (j.data?.dropped ?? 0)} of ${chunk.length} were saved. Do them in smaller groups.`);
    }
    done += (action === "approve" ? j.data?.approved : j.data?.rejected) ?? chunk.length;
  }
  return done;
}

export const decidedWords = (action: "approve" | "reject", done: number, asked: number): string =>
  action === "approve" ? `Approved ${done} of ${asked} — job-card due dates updated.` : `Rejected ${done} of ${asked}.`;

// ── Lead times ──────────────────────────────────────────────────────────────
export type LeadTimeSave = {
  BEDFRAME?: Record<string, number>;
  SOFA?: Record<string, number>;
  hookkaDDBuffer?: { BEDFRAME?: number; SOFA?: number };
};

export async function saveLeadTimes(values: LeadTimeSave, effectiveFrom: string, notes: string): Promise<void> {
  await send("/api/production/leadtimes", "PUT", { ...values, effectiveFrom, notes: notes || null }, "The lead times were not saved");
}

export async function deleteLeadTimeChange(id: string): Promise<void> {
  await send(`/api/production/leadtimes/history/${encodeURIComponent(id)}`, "DELETE");
}

export const autoScheduleQuestion = (next: boolean) => ({
  title: next ? "Turn auto-schedule ON?" : "Turn auto-schedule OFF?",
  message: next
    ? "New SO confirms will auto-compute job-card due dates from the lead times below. Existing orders are not changed until you Recalculate."
    : "New SO confirms will leave job-card due dates blank for staff to fill in manually. Existing due dates are left untouched.",
  confirmLabel: next ? "Turn ON" : "Turn OFF",
});

export async function setAutoSchedule(next: boolean): Promise<void> {
  await send("/api/production/leadtimes/settings", "PUT", { autoScheduleEnabled: next }, "The setting was not saved");
}

export const RECALC_QUESTION = {
  title: "Recalculate all due dates?",
  message:
    "Recalculate due dates on ALL existing production orders?\n\n" +
    "This will change every job card's due date using the current lead " +
    "times. Orders mid-production will see their department targets shift.",
};

/** Rewrites the due date of every job card of every existing production order. Returns the line to show. */
export async function recalcDueDates(): Promise<string> {
  const j = await send<Answer & { updatedPOs?: number; updatedJCs?: number; skipped?: number }>(
    "/api/production/leadtimes/recalc-all",
    "POST",
  );
  return `Updated ${j.updatedPOs ?? 0} POs / ${j.updatedJCs ?? 0} job cards` + (j.skipped ? ` (${j.skipped} skipped)` : "");
}

// ── Due dates of many orders at once ────────────────────────────────────────
export type DueDatePatch = { poId: string; jobCardId: string; dueDate: string };

/** One patch per job card of the chosen orders, in one department or in "ALL". The date only; the status is not touched. */
export function dueDatePatches(
  orders: { id: string; jobCards: { id?: string; departmentCode: string }[] }[],
  deptCode: string,
  date: string,
): DueDatePatch[] {
  return orders.flatMap((o) =>
    o.jobCards
      .filter((jc) => jc.id && (deptCode === "ALL" || jc.departmentCode === deptCode))
      .map((jc) => ({ poId: o.id, jobCardId: jc.id as string, dueDate: date })),
  );
}

/** Saves the dates. Throws when nothing was saved; returns the refused ones when some were. */
export async function saveDueDates(patches: DueDatePatch[]): Promise<{ failed: { error?: string }[] }> {
  const res = await fetch("/api/production-orders/bulk-patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ patches }),
    credentials: "include",
  });
  const j = (await res.json().catch(() => null)) as { results?: { success: boolean; error?: string }[]; error?: string; missingPermission?: string } | null;
  if (!res.ok) {
    throw new Error(
      j?.missingPermission
        ? "Save failed — you don't have permission to make this change. Nothing was saved."
        : `Save failed. ${serverWords(j?.error, res.status)} Nothing was saved.`,
    );
  }
  // An answer that cannot be read says nothing about the save: never report it as done.
  if (!Array.isArray(j?.results)) throw new Error("The server's answer could not be read. Refresh and check the dates before you save again.");
  return { failed: j.results.filter((x) => !x.success) };
}
