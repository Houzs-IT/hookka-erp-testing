// The API's database adapter hands columns back camelCased (est_value_sen arrives as estValueSen). A screen typed on the
// column names reads nothing from such a row, so it passes each row through here once, where it is fetched.
export function snakeKeys<T>(row: T): T {
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    if (snake !== key && out[snake] === undefined) out[snake] = value;
  }
  return out as T;
}
