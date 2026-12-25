import { specialWords } from "../../../lib/special-order-surcharge";
// ===========================================================================
// Production Order detail (mobile) — Order info rows and the per-card lines under
// each Stage Timeline department. Pure (no React) so the rules are testable.
//
// Every key below is a field GET /api/production-orders/:id really returns
// (MinimalPOOut / MinimalJobCardOut, _helpers.ts). PIC and QC Status are NOT
// here on purpose: a production order has no single PIC (PICs are per job card,
// shown in the timeline) and `qcStatus` is a GRN field, never a PO field.
// ===========================================================================

type Raw = Record<string, unknown>;

const text = (row: Raw, ...keys: string[]): string => {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
};
const numOrNull = (row: Raw, ...keys: string[]): number | null => {
  for (const k of keys) {
    const v = row[k];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

const CATEGORY: Record<string, string> = { BEDFRAME: "Bedframe", SOFA: "Sofa", ACCESSORY: "Accessory" };
const inches = (n: number): string => `${n}"`;

/** "Reference" repeats "Customer SO" on some orders (same value in both); hide it only then. */
export function referenceIsDuplicate(customerSO: string, reference: string): boolean {
  const a = customerSO.trim().toLowerCase();
  const b = reference.trim().toLowerCase();
  return a !== "" && a === b;
}

/** The Order info rows. The first block always shows ("—" when empty); the floor details are skipped when empty. */
export function orderInfoRows(doc: Raw, fullDate: (iso: string) => string, target: string): [string, string][] {
  const customerSO = text(doc, "customerSO", "customerSOId");
  const reference = text(doc, "reference", "customerReference");
  const rows: [string, string][] = [
    ["Product", text(doc, "productName", "productCode") || "—"],
    ["Quantity", `×${numOrNull(doc, "quantity") ?? 0}`],
    ["Customer", text(doc, "customerName") || "—"],
    ["Customer PO", text(doc, "customerPO", "customerPOId") || "—"],
    ["Customer SO", customerSO || "—"],
  ];
  if (!referenceIsDuplicate(customerSO, reference)) rows.push(["Reference", reference || "—"]);

  const optional: [string, string][] = [];
  const cat = text(doc, "itemCategory", "item_category");
  if (cat) optional.push(["Category", CATEGORY[cat.toUpperCase()] ?? cat]);
  optional.push(["Fabric", text(doc, "fabricCode", "fabric_code")]);
  optional.push(["Size", text(doc, "sizeLabel", "size_label")]);
  const gap = numOrNull(doc, "gapInches", "gap_inches");
  const divan = numOrNull(doc, "divanHeightInches", "divan_height_inches");
  const leg = numOrNull(doc, "legHeightInches", "leg_height_inches");
  optional.push(["Gap", gap !== null && gap > 0 ? inches(gap) : ""]);
  optional.push(["Divan height", divan !== null && divan > 0 ? inches(divan) : ""]);
  optional.push(["Leg height", leg !== null && leg > 0 ? inches(leg) : ""]);
  optional.push(["Special order", specialWords(text(doc, "specialOrder", "special_order"))]);
  optional.push(["State", text(doc, "customerState", "customer_state")]);
  optional.push(["Racking #", text(doc, "rackingNumber", "racking_number")]);
  const progress = numOrNull(doc, "progress");
  optional.push(["Progress", progress !== null ? `${Math.round(progress)}%` : ""]);
  optional.push(["Notes", text(doc, "notes")]);
  for (const r of optional) if (r[1]) rows.push(r);

  rows.push(["Expected DD", fullDate(target) || "—"]);
  return rows;
}

const CARD_STATUS: Record<string, string> = {
  WAITING: "Waiting",
  IN_PROGRESS: "In progress",
  PAUSED: "Paused",
  BLOCKED: "Blocked",
  COMPLETED: "Done",
  TRANSFERRED: "Transferred",
};

/**
 * One line per job card under its department: "Frame A · In progress · Sent 3 Nov · Due 5 Nov · 45 min".
 * `fmt` formats a date ("3 Nov"). Empty parts are skipped. Nothing here changes any state.
 */
export function cardLine(jc: Raw, fmt: (iso: string) => string): string {
  const status = text(jc, "status");
  const finished = status === "COMPLETED" || status === "TRANSFERRED";
  const label = text(jc, "wipLabel", "wip_label", "wipCode", "wip_code");
  const sent = text(jc, "distributedAt", "distributed_at");
  const due = text(jc, "dueDate", "due_date");
  const est = numOrNull(jc, "estMinutes", "est_minutes");
  const parts = [
    label,
    CARD_STATUS[status] ?? "",
    sent ? `Sent ${fmt(sent.slice(0, 10))}` : finished ? "" : "Not sent",
    !finished && due ? `Due ${fmt(due.slice(0, 10))}` : "",
    est !== null && est > 0 ? `${Math.round(est)} min` : "",
    // Only a card that has not started is "waiting on" an earlier stage; a started card already moved past it.
    (status === "WAITING" || status === "BLOCKED") && jc["prerequisiteMet"] === false ? "Earlier stage open" : "",
  ];
  return parts.filter(Boolean).join(" · ");
}
