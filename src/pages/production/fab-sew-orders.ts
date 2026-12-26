// The orders behind the Fab Sew stickers printed from the Fab Cut sheet. The
// sheet can show hundreds of rows, more ids than one address can carry, so they
// are asked for in parts. A part that does not arrive stops the print: a sticker
// set may be missing, never short.
import type { ProductionOrder } from "./types";

export const SCOPE_CHUNK = 200;
const AT_A_TIME = 3;
const ORDERS_URL = "/api/production-orders?fields=minimal&include=jobCards&scope=";

type Ask = (url: string) => Promise<Response>;
const askServer: Ask = (url) => fetch(url, { credentials: "include" });

/** Newest first, as the server lists them (created_at DESC, id DESC). */
function newestFirst(a: ProductionOrder, b: ProductionOrder): number {
  const [ca, cb] = [a.createdAt ?? "", b.createdAt ?? ""];
  if (ca !== cb) return ca === "" || (cb !== "" && ca > cb) ? -1 : 1; // no date sorts first there too
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

/** Every order matching one of `tokens`, in the order one single request gives. Throws when any part fails. */
export async function fetchScopedOrders(tokens: Iterable<string>, ask: Ask = askServer): Promise<ProductionOrder[]> {
  const ids = [...new Set(tokens)].filter(Boolean);
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += SCOPE_CHUNK) parts.push(ids.slice(i, i + SCOPE_CHUNK));
  const byId = new Map<string, ProductionOrder>();
  let next = 0;
  let failed = false;
  const work = async () => {
    while (!failed && next < parts.length) {
      const part = parts[next++];
      try {
        const res = await ask(ORDERS_URL + encodeURIComponent(part.join(",")));
        const body = (await res.json().catch(() => null)) as { success?: boolean; data?: ProductionOrder[] } | null;
        if (!res.ok || !body?.success || !Array.isArray(body.data)) throw new Error(`orders not loaded (${res.status})`);
        for (const o of body.data) byId.set(o.id, o);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_A_TIME, parts.length) }, work));
  const all = [...byId.values()];
  return parts.length > 1 ? all.sort(newestFirst) : all;
}

const groupOf = (o: ProductionOrder): string =>
  o.companySOId || o.salesOrderId || o.companyCOId || o.consignmentOrderId || "";

/**
 * The orders to make Fab Sew stickers for, given the order ids the Fab Cut sheet
 * shows. That sheet merges a sofa's pieces into ONE row carrying only the anchor
 * order's id, while its sibling orders hold the other pieces' Fab Sew cards. So
 * each visible sofa is widened to its merge group with the recipe of
 * buildBaseRows' cross-PO scan: same SO / CO, same base model, same fabric.
 * Bedframes and accessories keep their own rows, so no other line of their SO
 * comes along. Throws when anything could not be loaded.
 */
export async function loadFabSewOrders(poIds: ReadonlySet<string>, ask: Ask = askServer): Promise<ProductionOrder[]> {
  const all = await fetchScopedOrders(poIds, ask);
  const byId = new Map(all.map((o) => [o.id, o] as const));
  for (const id of poIds) if (!byId.has(id)) throw new Error("a listed order did not come back");
  const anchors = all.filter((o) => o.itemCategory === "SOFA" && poIds.has(o.id));
  for (const sib of await fetchScopedOrders(anchors.map(groupOf), ask)) {
    if (byId.has(sib.id)) continue;
    byId.set(sib.id, sib);
    all.push(sib);
  }
  const mergeKey = (o: ProductionOrder) =>
    JSON.stringify([groupOf(o), (o.productCode || "").split("-")[0], o.fabricCode || ""]);
  const wanted = new Set(anchors.filter((o) => groupOf(o)).map(mergeKey));
  return all.filter((o) => poIds.has(o.id) || wanted.has(mergeKey(o)));
}
