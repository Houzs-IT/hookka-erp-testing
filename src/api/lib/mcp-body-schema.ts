// ---------------------------------------------------------------------------
// mcp-body-schema.ts — the body schema of a catalogued write (owner brief
// 2026-12-16, "close the MCP coverage gaps"): the keys a route takes AND the
// type of each, read from the route's own validation, so propose_change can
// refuse a wrong value before anything is stored or written.
//
// The schema lives in mcp-write-overrides.json (`body: {key: type}`) and the
// generator copies it into the catalog as bodyTypes. A list of values is an
// enum: the lifecycle routes take action "void" | "unvoid" — never "delete",
// which the same route would also accept.
// ---------------------------------------------------------------------------

export type BodyType = "string" | "number" | "integer" | "boolean" | "ymd" | "ym" | "array" | "object" | "string[]" | "json" | ReadonlyArray<string | number | boolean>;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const YM = /^\d{4}-\d{2}$/;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Status / action values that delete or hide the record (a lifecycle "delete", a status DELETED): refused on every route. */
export const DELETE_VALUE = /^(delete|deleted|remove|removed|purge|purged|trash|trashed|hide|hidden|archive|archived|destroy|destroyed)$/i;

function valueError(key: string, t: BodyType, v: unknown): string | null {
  if (v === undefined) return null;
  if (Array.isArray(t)) return t.includes(v as string | number | boolean) ? null : `"${key}" must be one of ${t.map((x) => JSON.stringify(x)).join(", ")}.`;
  switch (t) {
    case "string":
      return typeof v === "string" ? null : `"${key}" must be text.`;
    case "number":
      return typeof v === "number" && Number.isFinite(v) ? null : `"${key}" must be a number.`;
    case "integer":
      return typeof v === "number" && Number.isInteger(v) ? null : `"${key}" must be a whole number.`;
    case "boolean":
      return typeof v === "boolean" ? null : `"${key}" must be true or false.`;
    case "ymd":
      return typeof v === "string" && YMD.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? null : `"${key}" must be a date YYYY-MM-DD.`;
    case "ym":
      return typeof v === "string" && YM.test(v) ? null : `"${key}" must be a month YYYY-MM.`;
    case "array":
      return Array.isArray(v) ? null : `"${key}" must be a list.`;
    case "string[]":
      return Array.isArray(v) && v.every((x) => typeof x === "string") ? null : `"${key}" must be a list of texts.`;
    case "object":
      return isPlain(v) ? null : `"${key}" must be a JSON object.`;
    case "json":
      return null;
  }
  return null;
}

/** null = every key the body carries has the type the route reads it as. Unknown keys are the fence's job (changeRequestAllowed). */
export function bodyTypeError(types: Readonly<Record<string, BodyType>> | undefined, body: unknown): string | null {
  if (!types || !isPlain(body)) return null;
  for (const [k, v] of Object.entries(body)) {
    const t = types[k];
    if (t === undefined) continue;
    const e = valueError(k, t, v);
    if (e) return e;
  }
  return null;
}
