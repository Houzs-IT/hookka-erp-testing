// What a change does besides the fields its card lists, said on the card before
// the person agrees. Each line was read from the handler that does it: change
// the handler, change the line.

type Obj = Record<string, unknown>;
type Line = string | false;
type Effects = Line[] | ((sent: Obj, before: Obj | null) => Line[]);

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const changes = (sent: Obj, before: Obj | null, ...keys: string[]): boolean => keys.some((k) => sent[k] !== undefined && text(sent[k]) !== text(before?.[k]));
const filled = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

const PAYSLIPS_LATER = "Payslips already made do not change until they are worked out again.";
const PUNCH_TIMES = [
  "That day's hours, overtime and automatic short-hour deduction are worked out again from these times. Hours typed in by hand stay.",
];
const LETTERHEAD = ["Purchase orders, goods receipts and purchase invoices of this company print these details."];
const MAILBOX_READERS = ["Whoever can read this mailbox can also read password reset emails sent to it."];

const orderEffects = (order: string): Effects => (sent, before) => {
  const from = text(before?.status);
  const to = changes(sent, before, "status") ? text(sent.status) : "";
  if (to === "CANCELLED") return [`The production orders and job cards of this ${order} that are not finished are cancelled too.`];
  if (to === "ON_HOLD") return [`The production orders of this ${order} that are not finished are put on hold too.`];
  if (from === "ON_HOLD" && to) return [`The production orders of this ${order} that are on hold start again.`];
  return [
    filled(sent.items) &&
      from !== "DRAFT" &&
      from !== "PENDING" &&
      `The production orders and job cards of this ${order} are made again from these lines. That is only possible while no work on them has started.`,
  ];
};

const deliveryOrderEffects: Effects = (sent, before) => {
  if (!changes(sent, before, "status")) return [];
  const from = text(before?.status);
  switch (text(sent.status)) {
    case "LOADED":
      return [
        from === "DRAFT" && "The goods leave stock and their racks are emptied.",
        "The customer is emailed that the goods are on the way, if they have an email address in Hookka and were not told yet.",
      ];
    case "DRAFT":
      return ["The goods go back into stock. Put them back on a rack yourself."];
    case "DELIVERED":
      if (from === "INVOICED") return ["The delivery order can be invoiced again."];
      return [
        sent.deliveryIncomplete === true || sent.deliveryIncomplete === 1
          ? "Its sales orders become Delivered. No invoice is made while the delivery has a problem."
          : "Its sales orders become Delivered and a draft invoice is made. The customer is emailed the invoice, if they have an email address in Hookka and did not get it yet.",
      ];
    case "CANCELLED":
      return from === "DRAFT"
        ? ["Its goods can be put on another delivery order."]
        : ["The goods go back into stock and can be put on another delivery order. Put them back on a rack yourself."];
    default:
      return [];
  }
};

const lines = (sent: Obj): Obj[] => (Array.isArray(sent.lines) ? (sent.lines as Obj[]) : []);

const supplierPaymentEffects: Effects = (sent) =>
  text(sent.action) === "unvoid"
    ? ["The payment counts again, and the purchase invoices it paid are paid by that amount again."]
    : ["The purchase invoices it paid are owed again by that amount."];

const issued = (v: unknown): boolean => text(v) === "APPROVED" || text(v) === "POSTED";
const received = (v: unknown): boolean => text(v) === "POSTED" || text(v) === "CONFIRMED";
const CREDIT_ISSUED = "The customer owes that much less, and the invoice it is for is brought down.";
const LEAVE_TOLD: Effects = (sent, before) => [
  changes(sent, before, "status") && (sent.status === "APPROVED" || sent.status === "REJECTED") && "The worker is told of the decision.",
];
const MATERIAL_OUT = ["The material is taken out of raw material stock."];

const EFFECTS: Record<string, Effects> = {
  "POST /api/sales-orders/:id/confirm": ["Finished stock is used first where it fits. Production orders and job cards are made for the rest."],
  "POST /api/consignment-orders/:id/confirm": ["Production orders and job cards are made for its lines."],
  "PUT /api/leaves": LEAVE_TOLD,
  "PUT /api/leaves/:id": LEAVE_TOLD,
  "POST /api/grn": (sent) => [
    sent.ocrUsed !== true &&
      sent.status !== "DRAFT" &&
      (sent.arrival_state === "ARRIVED" || (!sent.arrival_state && !sent.poId)) &&
      "The goods go into stock at once.",
  ],
  "PUT /api/grn/:id": (sent, before) => {
    if (!changes(sent, before, "status")) return [];
    if (received(sent.status) && !received(before?.status)) return ["Its purchase order shows these goods as received."];
    return [received(before?.status) && !received(sent.status) && "Its purchase order no longer counts these goods as received. They are not taken out of stock."];
  },
  "POST /api/credit-notes": (sent) => [issued(sent.status) && CREDIT_ISSUED],
  "PUT /api/credit-notes/:id": (sent, before) => [issued(sent.status) && !issued(before?.status) && CREDIT_ISSUED],
  "POST /api/credit-notes/:id/unpost": ["The customer owes the amount again, and the invoice goes back up."],
  "PUT /api/debit-notes/:id": (sent, before) => [
    sent.status === "POSTED" && before?.status !== "POSTED" && "The customer owes that much more, and the invoice it is for is raised.",
  ],
  "POST /api/debit-notes/:id/unpost": (_sent, before) => [before?.status === "POSTED" && "The customer no longer owes the amount."],
  "PUT /api/invoices/:id": (sent, before) => {
    if (!changes(sent, before, "status")) return [];
    if (sent.status === "CANCELLED") return ["The customer no longer owes it, the accounts are reversed, and the delivery can be invoiced again."];
    return [sent.status === "SENT" && before?.status === "DRAFT" && "Its sales orders are shown as invoiced."];
  },
  "POST /api/delivery-orders/:id/resolve-incomplete": [
    "The invoice that was held back is made as a draft. The customer is emailed it, if they have an email address in Hookka and did not get it yet.",
  ],
  "POST /api/delivery-orders/:id/reverse-to-dispatched": ["Its invoice is cancelled, if it has one."],
  "POST /api/delivery-returns/:id/cancel": (_sent, before) => [
    before?.status === "RETURNED_TO_STOCK" && "The goods that were put back into stock are taken out again.",
  ],
  "POST /api/consignment-notes/:id/return": ["The returned pieces go back into stock."],
  "POST /api/purchase-returns/:id/issue-dn": ["We then owe the supplier that much less, and the accounts are updated. The invoice it is claimed from can no longer be cancelled."],
  "POST /api/purchase-invoices/:id/void": ["The goods received on it can be invoiced again, and its entry in the accounts is reversed."],
  "POST /api/purchase-invoices/:id/unvoid": ["The goods received on it count as invoiced again."],
  "POST /api/production-orders/:id/cancel": ["Its job cards that are not finished are cancelled too."],
  "POST /api/production-orders/:id/uncancel": ["The job cards that were cancelled with it come back."],
  "POST /api/production-leadtimes/recalc-all": ["Job cards already sent out keep their date."],
  "POST /api/production/leadtimes/recalc-all": ["Job cards already sent out keep their date."],
  "PUT /api/service-orders/:id/mode": (sent) => [
    sent.mode === "REPRODUCE" && "Production orders are made for the replacement goods.",
    sent.mode === "STOCK_SWAP" && "The replacement pieces are set aside from finished stock.",
  ],
  "PUT /api/service-orders/:id/status": (sent, before) => [
    sent.status === "CANCELLED" && before?.mode === "REPRODUCE" && "The production orders for its replacement goods are cancelled too.",
    sent.status === "CANCELLED" && before?.mode === "STOCK_SWAP" && "The pieces set aside for it go back into stock.",
    before?.status === "CANCELLED" && before.mode === "REPRODUCE" && "The production orders that its cancel stopped go back to where they were.",
    before?.status === "CANCELLED" && before.mode === "STOCK_SWAP" && "The pieces are set aside from stock again. If they have been used since, this is refused.",
  ],
  "POST /api/rd-projects/:id/issuances": MATERIAL_OUT,
  "POST /api/rd-projects/:id/issuances/batch": MATERIAL_OUT,
  "POST /api/worker-penalties/:id/approve": ["It is taken off the worker's pay in the first month whose payroll is not approved yet."],
  "PUT /api/payslips": (sent) =>
    sent.status === "DRAFT"
      ? ["The month's salary advances can be edited again, and its penalties come off the payslips."]
      : sent.status === "APPROVED" || sent.status === "PAID"
        ? ["The month's salary advances are locked, and its penalties are posted to the payslips."]
        : [],
  "POST /api/qc-pending/:id/complete": (sent) => [
    sent.subjectType === "JOB_CARD" &&
      Array.isArray(sent.items) &&
      (sent.items as Obj[]).some((i) => i?.result === "FAIL") &&
      "A failed check on work in progress puts its job card back to be done again.",
  ],
  "POST /api/meetings/meetings": ["The people invited can be sent an email about it."],
  "PATCH /api/meetings/meetings/:id": ["The people invited can be sent an email about the change."],
  "PUT /api/workers/:id": (sent, before) => [
    changes(sent, before, "joinDate", "resignedAt", "status") && "This worker's payslips that are not approved yet are brought in line with it.",
    changes(sent, before, "basicSalarySen") && `The basic salary in use now is corrected to this amount. ${PAYSLIPS_LATER}`,
    changes(sent, before, "status") && text(sent.status) !== "ACTIVE" && "The worker app stops working for them after their last working day, or now when no last day is set.",
  ],
  "POST /api/workers": ["Months whose payslips are already made and not approved get a payslip for this worker."],
  "POST /api/payslips": (sent) => [
    filled(sent.onlyWorkerIds)
      ? "The payslips of the named workers for this month are made again. An approved payslip is never changed."
      : sent.regenerate === true
        ? "All payslips of this month are made again. It is refused when one of them is already approved."
        : "Payslips are made for all workers of this month.",
  ],
  "PUT /api/attendance/:id/times": PUNCH_TIMES,
  "POST /api/attendance/punch": PUNCH_TIMES,
  "POST /api/payroll-hour-deductions": [`It replaces the deduction this worker already has on that day, if there is one. ${PAYSLIPS_LATER}`],
  "POST /api/payroll-hour-deductions/auto-from-punch": ["The day's automatic deduction is worked out again from these times. A deduction typed in by hand stays."],
  "POST /api/payroll-hour-deductions/settle-period": [
    `Every worker's automatic short-hour deductions of this month are worked out again. Deductions typed in by hand stay. ${PAYSLIPS_LATER}`,
  ],
  "PUT /api/sales-orders/:id": orderEffects("sales order"),
  "PUT /api/consignment-orders/:id": orderEffects("consignment order"),
  "PUT /api/delivery-orders/:id": deliveryOrderEffects,
  "POST /api/delivery-orders/packing-list-first": ["One draft delivery order is made for each customer and delivery address, and one packing list with all of them."],
  "POST /api/grn/:id/cancel": [
    "Everything received on it is taken out of stock again, and the purchase order shows it as still to come. It is refused when some of it was already used or invoiced.",
  ],
  "POST /api/accounting/purchase-credit-notes/:id/void": ["The credited amount is owed to the supplier again, also on the invoices it was used on."],
  "POST /api/supplier-payments/:paymentNo/lifecycle": supplierPaymentEffects,
  "POST /api/supplier-payments/:paymentNo/void": supplierPaymentEffects,
  "POST /api/accounting/payment-vouchers/:id/lifecycle": (sent) =>
    text(sent.action) === "unvoid" ? ["The voucher counts again."] : ["The voucher no longer counts, and the bills it paid are owed again."],
  "POST /api/payments/:id/restate": ["The receipt keeps its number. Its money comes off the invoices it was on and goes to the invoices listed here."],
  "POST /api/service-orders/:id/returns/:rid/scrap": ["One piece is taken out of stock as damaged, and its cost is written off."],
  "POST /api/announcements": (sent) => {
    const people = filled(sent.targetUserIds);
    const floor = filled(sent.targetDeptCodes) || filled(sent.targetWorkerIds);
    return [
      people && "The named people get it under the bell in Hookka.",
      floor && "The named departments and workers get it in the worker app.",
      !people && !floor && "Every worker gets it in the worker app.",
    ];
  },
  "POST /api/organisations": LETTERHEAD,
  "PATCH /api/organisations/:id": LETTERHEAD,
  "POST /api/production-orders/packing-rack-tokens": ["Whoever has the sticker or its link can set the rack without signing in."],
  "POST /api/work-orders/:id/cancel": [
    "Its extra pieces that are not finished are cancelled. The customers' pieces on it wait to be produced again, and may be filled from stock.",
  ],
  "POST /api/work-orders/:id/reduce": [
    "The customers' pieces taken off wait to be produced again, and may be filled from stock. With nothing left on it the production order is cancelled.",
  ],
  "POST /api/order-pieces/swap": [
    "The finished piece and the steps under it go to the other order. The order it came from has to make its own piece again.",
  ],
  "POST /api/stock-adjustments/wip-bulk": (sent) => [
    lines(sent).some((l) => l?.jobCardId) && "The order a piece is taken from has to make that piece again.",
    lines(sent).some((l) => text(l?.direction) === "IN") && "What comes into stock goes to the orders waiting for it.",
  ],
  "POST /api/meetings/links": ["Staff of the group companies can book a meeting with this link."],
  "POST /api/mail-center/access": MAILBOX_READERS,
  "POST /api/mail-center/addresses": MAILBOX_READERS,
  "PATCH /api/mail-center/addresses/:id": MAILBOX_READERS,
  "PUT /api/mail-center/scope-level": ["Whoever can read a mailbox can also read password reset emails sent to it."],
};

export const ROUTES_WITH_EFFECTS = Object.keys(EFFECTS);

export function alsoHappens(route: { method: string; path: string }, sent: unknown, before: Obj | null): string[] {
  const effects = EFFECTS[`${route.method} ${route.path}`];
  if (!effects) return [];
  const body = sent && typeof sent === "object" && !Array.isArray(sent) ? (sent as Obj) : {};
  return (typeof effects === "function" ? effects(body, before) : effects).filter((line): line is string => Boolean(line));
}
