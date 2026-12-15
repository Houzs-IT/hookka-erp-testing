// ============================================================
// Order notifications (HK-0025) — the "Send Notification" button on the
// Production Overview. An order notice is an ANNOUNCEMENT (same table, same
// targeting, same worker-phone feed, same read-receipts) that also carries a
// priority and the order it is about. Shared by the Overview dialog (FE) and
// POST /api/announcements (BE) so the two cannot disagree on the values.
// ============================================================

export const ORDER_PRIORITIES = ["URGENT", "OVERDUE", "PRIORITY"] as const;
export type OrderPriority = (typeof ORDER_PRIORITIES)[number];

export const ORDER_PRIORITY_LABEL: Record<OrderPriority, string> = {
  URGENT: "Urgent - needs immediate attention",
  OVERDUE: "Overdue - past the required completion date",
  PRIORITY: "Normal / Priority - finish ahead of other orders",
};

/** Unknown / missing -> null (an ordinary announcement). */
export function readOrderPriority(v: unknown): OrderPriority | null {
  const s = String(v ?? "").trim().toUpperCase();
  return (ORDER_PRIORITIES as readonly string[]).includes(s)
    ? (s as OrderPriority)
    : null;
}

/**
 * URGENT / OVERDUE ride the existing WARNING category, which the worker
 * phone already renders as a red highlighted card + must-ack popup.
 */
export function orderNoticeCategory(p: OrderPriority): "WARNING" | "GENERAL" {
  return p === "PRIORITY" ? "GENERAL" : "WARNING";
}

const ASK: Record<OrderPriority, string> = {
  URGENT: "Please prioritise this order first.",
  OVERDUE: "Please prioritise this order first.",
  PRIORITY: "Please complete this order ahead of other orders.",
};

function ddmmyyyy(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso || "-";
}

/**
 * Start of today in Malaysia (UTC+8, no DST) as a UTC ISO instant - the
 * "already sent today" cutoff. A UTC date would split 07:00 / 09:00 MYT into
 * two days and merge 23:30 with the next 07:00.
 */
export function mytDayStartIso(now: Date = new Date()): string {
  const d = new Date(now.getTime() + 8 * 3_600_000);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - 8 * 3_600_000).toISOString();
}

/**
 * HK-0155: where an order notice's bell row opens, instead of the whole order list.
 * One order: the Overview filtered to it (`?soId=`, a substring filter on the
 * order no.) plus `?po=<id>`, which the /m Updates tab turns into that order's
 * department-stage screen. Several orders of one SO: the Overview filtered to that
 * SO (trailing dash, as productionOverviewHref). Anything else: the Overview.
 */
export function orderNoticeLink(orders: { id: string; poNo: string }[]): string {
  if (orders.length === 1) {
    const { id, poNo } = orders[0];
    return `/production?soId=${encodeURIComponent(poNo)}&po=${encodeURIComponent(id)}`;
  }
  const sos = new Set(orders.map((o) => (/-\d+$/.test(o.poNo) ? o.poNo.replace(/-\d+$/, "") : "")));
  const [so] = [...sos];
  return sos.size === 1 && so ? `/production?soId=${encodeURIComponent(`${so}-`)}` : "/production";
}

/**
 * HK-0170: where a "worker acknowledged" alert leads — the notice's orders, not
 * the Announcements form. Reads the stored order_no (", "-joined) / order_id
 * (sorted, ","-joined) columns. Ids are only paired when there is one order;
 * with several, orderNoticeLink uses the order numbers alone.
 */
export function ackAlertLink(orderNo: string | null | undefined, orderId: string | null | undefined): string {
  const poNos = String(orderNo ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (poNos.length === 0) return "/announcements";
  const ids = String(orderId ?? "").split(",").map((s) => s.trim());
  return orderNoticeLink(poNos.map((poNo, i) => ({ id: ids[i] ?? "", poNo }))).replace(/&po=$/, "");
}

/** Hard cap per notice - enforced by POST /api/announcements, mirrored in the dialog. */
export const MAX_NOTICE_ORDERS = 10;

export type NoticeOrder = {
  poNo: string;
  model: string;
  requiredDate: string;
  /** The customer's own PO number (sales order customerPOId); "-" when none
   *  (consignment orders have none). Owner 2026-12-15. */
  customerPO?: string | null;
  /** Kept for callers; no longer printed (owner 2026-12-15: a finished order
   *  leaves the notice, so a status line only goes stale). */
  status?: string;
};

/** One notice for one OR several orders (HK-0025 review: one push per batch). */
export function buildOrderNotice(o: {
  priority: OrderPriority;
  orders: NoticeOrder[];
  note?: string;
}): { title: string; body: string } {
  const note = (o.note ?? "").trim();
  const one = (x: NoticeOrder) => [
    `Order No.: ${x.poNo}`,
    `Customer PO: ${String(x.customerPO ?? "").trim() || "-"}`,
    `Model: ${x.model || "-"}`,
    `Required Date: ${ddmmyyyy(x.requiredDate)}`,
  ];
  const blocks = o.orders.map((x) => one(x).join("\n"));
  const lines = [
    blocks.join("\n\n"),
    `Priority: ${o.priority}`,
    "",
    ...(note ? [note, ""] : []),
    ASK[o.priority],
  ];
  const n = o.orders.length;
  return {
    title:
      n === 1
        ? `${o.priority} ORDER - ${o.orders[0].poNo}`
        : `${o.priority} ORDERS - ${n} orders`,
    body: lines.join("\n"),
  };
}

/**
 * Drop finished orders from an order notice (owner 2026-12-15: "这些如果
 * complete了不能remove掉？"). The stored notice is static text written on the
 * day it was sent, so the worker GET prunes it on read instead: every
 * paragraph whose FIRST line names a done order loses its 4-line order block
 * (Order No. / Customer PO / Model / Required Date — see buildOrderNotice;
 * notices sent before 2026-12-15 had Current Status in place of Customer PO),
 * and the "N orders" count in a multi-order title drops to what is left.
 * Works on each translation too: the order number is copied verbatim into
 * every language and the block keeps its 4 lines.
 *
 * The caller hides the whole notice when no order is left; this only handles
 * the partly-done case.
 */
export function pruneOrderNotice(
  n: { title: string; body: string },
  doneOrderNos: string[],
  total: number,
): { title: string; body: string } {
  const done = doneOrderNos.filter(Boolean);
  if (done.length === 0) return n;
  const paras = n.body.split("\n\n");
  const kept: string[] = [];
  for (const p of paras) {
    const lines = p.split("\n");
    if (done.some((no) => lines[0]?.includes(no))) {
      const rest = lines.slice(4).join("\n");
      if (rest.trim()) kept.push(rest);
    } else {
      kept.push(p);
    }
  }
  const left = Math.max(0, total - done.length);
  const title =
    total > 1 && left < total
      ? n.title.replace(String(total), String(left))
      : n.title;
  return { title, body: kept.join("\n\n") };
}
