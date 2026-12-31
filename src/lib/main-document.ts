/**
 * The document a relationship map puts in its one box: the first that is still valid.
 * A cancelled one only when there is no other (then the newest).
 */
export function mainDocument<T extends { status: string }>(list: T[]): T | undefined {
  return list.find((d) => (d.status || "").toUpperCase() !== "CANCELLED") ?? list[list.length - 1];
}
