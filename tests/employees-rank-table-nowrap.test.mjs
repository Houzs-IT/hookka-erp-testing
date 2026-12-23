// Employees dashboard: the Upper / Lower half tables keep each cell on one line.
// In two columns the Lower half wrapped "143.3 / 143.3 h", "Foam Bonding" and
// names over two lines, so rows grew to different heights. A narrow screen
// scrolls the table sideways instead (overflow-x-auto on the wrapper).
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const src = readFileSync(new URL("../src/pages/dashboards/EmployeesDashboard.tsx", import.meta.url), "utf8");

test("the worker rank tables do not wrap cells", () => {
  const block = src.slice(src.indexOf("const rankTable"), src.indexOf("return (\n    <div className=\"space-y-3\">"));
  assert.match(block, /<div className="overflow-x-auto">\s*<table className="w-full whitespace-nowrap /);
});
