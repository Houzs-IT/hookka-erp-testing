// How much of an order has gone out while the rest is still here: "1/5 delivered".
// One rule for the Sales list on the computer and on the phone.

const SAYS_IT = new Set(["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "SHIPPED", "DELIVERED"]);

/** "" when nothing has gone out, when all of it has, or when the status already says more. */
export function partDelivered(status: string, delivered: number, ordered: number): string {
  if (!SAYS_IT.has(status) || !(delivered > 0) || !(delivered < ordered)) return "";
  return `${delivered}/${ordered} delivered`;
}
