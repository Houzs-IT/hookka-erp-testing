// ---------------------------------------------------------------------------
// mcp-job-card-plain.ts — the plain-language view of a propose_job_card_complete
// proposal (owner 2026-12-17): office staff read one sentence and a short
// before / after list (Order, Stage, Status, Completion date, Person in
// charge) — never an internal id, a field name or a raw status code — and what
// else the ERP does when the card completes, in plain words.
//
// Worked out from the stored payload when shown (chat summary, the Approvals
// page, the Super Admin view); the payload, the stale check and the audit row
// keep their own field labels and values unchanged. Type-only imports: this
// file is imported by mcp-change.ts.
// ---------------------------------------------------------------------------
import type { ChangePayload, DocField } from "./mcp-change";
import { oneLine } from "./mcp-safe-text";

export const JOB_CARD_TOOL = "propose_job_card_complete";

/** What the ERP also does when a card turns completed, in the words office staff use. */
export const PLAIN_EFFECTS = ["Moves the finished pieces into work-in-progress stock", "Records the labour cost for this stage", "Uses up the raw materials for this stage from stock", "Updates the production order's progress"];
/** Un-scanned pieces of the card get the PIC (applyPoUpdate piece_pics). */
export const piecesEffect = (who: string): string => (who ? `Pieces not yet scanned are recorded as done by ${who}` : "Pieces not yet scanned are recorded as done");
/** Stored as the proposal's notes by the builder (checked at propose time); shown as effects. */
export const lastStageNote = (poNo: string): string => `This is the last stage, so production order ${clean(poNo)} will be marked complete.`;
export const soReadyNote = (soNo: string): string => `Sales order ${clean(soNo)} will then be ready to ship.`;

export type PlainView = {
  sentence: string;
  facts: { label: string; value: string }[];
  changes: { label: string; before: string; after: string }[];
  effects: string[];
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v)).trim();
// eslint-disable-next-line no-control-regex -- a value can never forge a line
const clean = (t: string): string => oneLine(t.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " "));

/** 2026-12-17 → "17 Dec 2026"; empty → "not set". */
export function plainDate(v: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(v));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return str(v) ? clean(str(v)) : "not set";
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** WAITING → "Waiting", IN_PROGRESS → "In progress"; empty → "not started". */
export function plainStatus(v: unknown): string {
  const t = str(v).replace(/_/g, " ").toLowerCase();
  return t ? clean(t.charAt(0).toUpperCase() + t.slice(1)) : "not started";
}

const field = (fields: DocField[], suffix: string): DocField | undefined => fields.find((f) => f.label.endsWith(suffix));

/** The plain view of a job card proposal; null for any other tool. */
export function plainJobCard(p: Partial<ChangePayload>): PlainView | null {
  if (p.name !== JOB_CARD_TOOL || !Array.isArray(p.docs) || !p.docs[0]) return null;
  const d = p.docs[0];
  const fields = Array.isArray(d.fields) ? d.fields : [];
  const st = field(fields, " status");
  const date = field(fields, " completion date");
  const pic = field(fields, " PIC");
  if (!st || !date || !pic) return null;
  const order = clean(str(d.number)) || "the production order";
  const stage = clean(st.label.slice(0, -" status".length)) || "this stage";
  const completing = !st.watch;
  const day = plainDate(date.intended);
  const who = clean(str(pic.intended));
  const changes: PlainView["changes"] = [];
  if (completing) changes.push({ label: "Status", before: plainStatus(st.before), after: plainStatus(st.intended) });
  changes.push({ label: "Completion date", before: plainDate(date.before), after: day });
  changes.push({ label: "Person in charge", before: clean(str(pic.before)) || "none", after: who || "none" });
  const effects = completing ? [...PLAIN_EFFECTS, piecesEffect(who), ...(p.notes ?? []).map((n) => clean(str(n)).replace(/\.$/, ""))] : [];
  const by = who ? `, done by ${who}` : "";
  return {
    sentence: completing ? `Mark the ${stage} job card of ${order} as completed on ${day}${by}.` : `Change the ${stage} job card of ${order} (already completed) to completed on ${day}${by}.`,
    facts: [
      { label: "Order", value: order },
      { label: "Stage", value: stage },
    ],
    changes,
    effects,
  };
}

/** The plain view as summary lines (the chat summary and the Approvals page). */
export function plainLines(v: PlainView): string[] {
  return [...v.facts.map((f) => `${f.label}: ${f.value}`), ...v.changes.map((c) => `${c.label}: ${c.before} -> ${c.after}`)];
}
