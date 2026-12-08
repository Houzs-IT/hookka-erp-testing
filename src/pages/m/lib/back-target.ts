// back-target — decides what a phone/tablet "Back" button does. Pure: the hook in use-back.ts feeds it the
// browser state, and the node tests call it directly.
//
// Rule (Phase 12 B12-10): go back in history ONLY when the previous entry is a phone-shell page (/m or /m/...)
// this tab rendered. In every other case (cold start, shared/notification link, bookmark, PWA launch, a phone
// bounced here from a desktop path, the previous page unknown) go UP the route tree instead, with `replace`
// so the button is not a trap when pressed twice.

/** Is `path` a phone-shell route? ("/m" or "/m/..."; not "/mail", not "/m?x" lookalikes). */
export function isMobilePath(path: string | null | undefined): boolean {
  if (!path) return false;
  return path === "/m" || path.startsWith("/m/");
}

/**
 * The parent screen of a phone route.
 *   /m/sales/ID/item/ITEM → /m/sales/ID          (line item → its document)
 *   /m/sales/ID           → /m/sales             (record → module list)
 *   /m/serviceorders/sv/ID[/edit] → /m/serviceorders/sv/ID | /m/serviceorders
 *   /m/finance/SCREEN/ID  → /m/finance/SCREEN → /m/finance
 *   /m/receivables/VIEW/ID → /m/receivables/VIEW → /m/receivables
 *   /m/<slug> and anything else one level deep → /m (Home)
 */
export function mobileParent(pathname: string): string {
  const segs = pathname.split("?")[0].split("#")[0].split("/").filter(Boolean); // ["m", ...]
  if (segs[0] !== "m" || segs.length <= 1) return "/m";
  const rest = segs.slice(1).map((s) => s);
  const [slug] = rest;
  if (slug === "serviceorders" && rest[1] === "sv") {
    if (rest.length >= 4) return `/m/serviceorders/sv/${rest[2]}`; // /sv/ID/edit → the order
    return "/m/serviceorders"; // /sv/new, /sv/ID
  }
  if (slug === "finance" || slug === "receivables") {
    return rest.length <= 1 ? "/m" : `/m/${rest.slice(0, rest.length - 1).join("/")}`;
  }
  if (rest.length >= 4 && rest[2] === "item") return `/m/${rest[0]}/${rest[1]}`;
  if (rest.length >= 2) return `/m/${rest[0]}`;
  return "/m";
}

export type BackDecision = { kind: "history" } | { kind: "replace"; to: string };

export function resolveBack(input: {
  /** history.state.idx (0 when the entry was not created by the router) */
  idx: number;
  /** path of the entry before this one, from the nav trail; null when unknown */
  previousPath: string | null;
  /** the page the button is on */
  pathname: string;
  /** a screen's own fallback; defaults to the route parent */
  fallback?: string;
}): BackDecision {
  const { idx, previousPath, pathname, fallback } = input;
  if (idx > 0 && isMobilePath(previousPath)) return { kind: "history" };
  return { kind: "replace", to: fallback ?? mobileParent(pathname) };
}
