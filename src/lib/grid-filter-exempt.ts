/** True when one column filter does not apply to a row (DataGrid's `forceShowKeys`
 *  and `revealDefaultFilters`). `setWith` is the force-shown rows there were when
 *  the operator set the filter; undefined = the page's own default filter. */
export function filterSkipsRow(
  rowKey: string,
  s: { setWith: ReadonlySet<string> | undefined; forceShow: ReadonlySet<string>; revealDefault: boolean },
): boolean {
  if (!s.setWith) return s.revealDefault || s.forceShow.has(rowKey);
  return s.forceShow.has(rowKey) && !s.setWith.has(rowKey);
}
