// Which menu links the server's hidden list takes away. A prefix covers the path itself and what is below it,
// except the links below "/procurement" that have a right of their own (nav-permissions.ts): the server lists
// those by name when they are denied, so the purchase-order entry must not take them too.
const OWN_RIGHT = ["/procurement/grn", "/procurement/pi"];

const under = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);

export function navAllowed(navHidden: readonly string[], href: string): boolean {
  const path = (href || "").split("?")[0];
  const own = OWN_RIGHT.find((o) => under(path, o));
  return !navHidden.some((p) => under(path, p) && (!own || under(p, own)));
}
