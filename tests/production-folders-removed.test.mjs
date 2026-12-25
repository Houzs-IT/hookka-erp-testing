// Production Folders removed (owner 2026-12-24: unused). Old links must land on
// Production, not on /production/:id (the PO redirect); the other batch actions stay.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");

test("old Folders links redirect to /production", () => {
  const routes = read("src/dashboard-routes.tsx");
  for (const p of ["/production/folders", "/production/folders/:id"]) {
    assert.ok(routes.includes(`{ path: '${p}', element: <Navigate to="/production" replace /> }`), p);
  }
});

test("the API is gone and the other batch actions stay", () => {
  assert.equal(existsSync("src/api/routes/production-folders.ts"), false);
  assert.doesNotMatch(read("src/api/worker.ts"), /production-folders/);
  const bar = read("src/pages/production/components/BatchActionToolbar.tsx");
  for (const label of ["Apply Due Date", "Apply Completion", "Apply PIC"]) assert.ok(bar.includes(`/> ${label}`), label);
  assert.doesNotMatch(bar, /onSaveToFolder|onRemoveFromFolder/);
});
