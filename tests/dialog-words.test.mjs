// The button beside "Cancel order" must not also say "Cancel".
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { leaveAloneLabel } = await import(pathToFileURL(resolve(process.cwd(), "src/lib/dialog-words.ts")).href);

test("a question about cancelling offers Go back; other questions offer Cancel", () => {
  assert.equal(leaveAloneLabel("Cancel PO?"), "Go back");
  assert.equal(leaveAloneLabel("Cancel this case?"), "Go back");
  assert.equal(leaveAloneLabel("Delete this photo?"), "Cancel");
  assert.equal(leaveAloneLabel("Cancelled orders are hidden. Show them?"), "Cancel");
  assert.equal(leaveAloneLabel(undefined), "Cancel");
});

test("both question boxes use it", () => {
  for (const f of ["src/components/ui/confirm-dialog.tsx", "src/pages/m/screens/comms/comms-overlay.tsx"]) {
    assert.match(readFileSync(f, "utf8"), /cancelLabel \?\? leaveAloneLabel\(/, f);
  }
});
