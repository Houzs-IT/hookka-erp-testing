// The summary a person says yes to shows a long value in full.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { changeSummary } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/mcp-change.ts")).href);

test("a long new value is on the summary to its last character", () => {
  const long = `${"word ".repeat(80)}THE-END`;
  const p = { method: "PATCH", path: "/api/x/1", module: "sales-orders", body: {}, docs: [{ number: "SO-1", fields: [{ label: "remarks", get: "remarks", before: "old", intended: long }] }] };
  assert.match(changeSummary(p), /THE-END/);
});
