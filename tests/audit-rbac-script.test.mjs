// The route-check report reads a whole handler, a path with braces included.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("handlers behind a shared gate are not reported as unchecked", () => {
  const out = execFileSync(process.execPath, ["audit-rbac.mjs"], { encoding: "utf8" });
  const unchecked = out.split("\n").filter((l) => /^\s+(GET|POST|PUT|PATCH|DELETE)\s+\/api\//.test(l));
  assert.match(out, /NO GUARD FOUND\s+\d+/);
  assert.equal(unchecked.filter((l) => l.includes("service-case-approvals") && l.includes("{")).length, 0, unchecked.join("\n"));
  assert.equal(unchecked.filter((l) => /\/api\/(warehouse|bom|raw-materials|service-cases)(\/|\s)/.test(l)).length, 0, unchecked.join("\n"));
});
