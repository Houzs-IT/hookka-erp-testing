// Every API route checks something, or the report script says why it does not.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("no route is left without a check or a recorded reason", () => {
  const out = execFileSync(process.execPath, ["audit-rbac.mjs"], { encoding: "utf8" });
  assert.match(out, /NO GUARD FOUND\s+0 /, out);
  assert.match(out, /stale reasons\s+0$/m, out);
});
