// The pure half of use-older-list.ts.

/** `params` added to a list address that may already carry its own. */
export function withParam(url: string, name: "q" | "before" | "status" | "id", value: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(value)}`;
}

/** Loaded rows, then the rows only the search found (all older), each once. */
export function unionById<T extends { id: string }>(loaded: T[], found: T[]): T[] {
  if (found.length === 0) return loaded;
  const seen = new Set(loaded.map((r) => r.id));
  return [...loaded, ...found.filter((r) => !seen.has(r.id) && !!seen.add(r.id))];
}
