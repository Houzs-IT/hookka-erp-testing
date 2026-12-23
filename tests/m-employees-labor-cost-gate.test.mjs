// m-employees-labor-cost-gate.test.mjs — E-M3 BEHAVIOUR (Phase 5): the real mobile Labor Cost screen is server-rendered with MOCKED
// permissions and fixture data, and the requests it makes are recorded. Nothing here touches a network or real data.
//   • payroll:read role           → the payroll-basis request (/api/dashboard/prototype/labour) IS made and the rows render;
//   • payslips:read, no payroll   → that request is NOT made (the server would 403 it) and no payroll-basis data is shown;
//   • permissions still loading   → a loading state, no data requests at all;
//   • no workers / payslips right → the locked card, no data requests at all.
import test from "node:test";
import assert from "node:assert/strict";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";

globalThis.React = React;
globalThis.__BUILD_ID__ = "test";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_stub-loader.mjs", pathToFileURL("./"));
const { MemoryRouter } = await import("react-router-dom");
const { ResponsiveLayoutProvider, resolveResponsiveLayout } = await import(pathToFileURL(resolvePath(process.cwd(), "src/pages/m/lib/responsive-layout.tsx")).href);

const LABOUR = "/api/dashboard/prototype/labour";
// Mocked data: one worker, one production department, one logged day in the month.
const fixtures = (perms) => ({
  ...(perms ? { "/api/auth/me/permissions": { permissions: perms, navHidden: [], dashboardTabs: null } } : {}),
  "/api/workers": { data: [{ id: "w1", empNo: "EMP-001", name: "Test Worker", departmentCode: "UPH", status: "ACTIVE", basicSalarySen: 260000, workingHoursPerDay: 9, workingDaysPerMonth: 26 }] },
  "/api/departments": { data: [{ code: "UPH", name: "Upholstery", isProduction: true, sequence: 1 }] },
  "/api/working-hour-entries?": { data: [{ workerId: "w1", date: "2026-11-03", hours: 8, departmentCode: "UPH", category: "SOFA" }] },
  "/api/kv-config/public_holidays": { data: [] },
  "/api/workers/salary/effective": { data: { w1: 260000 } },
  "/api/pay-rules": { data: { versions: [] } },
  [LABOUR]: { data: [] },
});

async function render({ perms, loadingPerms = false }) {
  globalThis.__CACHED_FIXTURES__ = fixtures(loadingPerms ? null : perms);
  globalThis.__CACHED_LOADING__ = loadingPerms ? ["/api/auth/me/permissions"] : [];
  globalThis.__CACHED_REQUESTS__ = [];
  const mod = await import(pathToFileURL(resolvePath(process.cwd(), "src/pages/m/screens/employees/LaborCostSection.tsx")).href);
  const layout = resolveResponsiveLayout(390);
  const html = renderToStaticMarkup(
    h(ResponsiveLayoutProvider, { value: layout }, h(MemoryRouter, { initialEntries: ["/m/employees?section=labor-cost&from=2026-11-01&to=2026-11-30"] }, h(mod.default))),
  );
  const requests = [...globalThis.__CACHED_REQUESTS__];
  return { html, text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), requests, labourAsked: requests.some((u) => u.startsWith(LABOUR)) };
}

test("a role with payroll:read: the payroll-basis request is made and Labor Cost renders", async () => {
  const r = await render({ perms: ["workers:read", "payslips:read", "payroll:read"] });
  assert.equal(r.labourAsked, true, "asks for the payroll labour figure");
  assert.ok(r.requests.some((u) => u.startsWith("/api/workers")), "loads the workers");
  assert.ok(!/Loading labor cost|Couldn.t load|locked|do not have/i.test(r.text), `renders content, not a status card: ${r.text.slice(0, 200)}`);
});

test("a role with payslips:read but NOT payroll:read: no payroll-basis request, none of its data shown", async () => {
  const r = await render({ perms: ["workers:read", "payslips:read"] });
  assert.equal(r.labourAsked, false, `must not request ${LABOUR} (the server answers 403); asked: ${r.requests.join(", ")}`);
  assert.ok(r.requests.some((u) => u.startsWith("/api/workers")), "the section itself still loads (logged-hours basis, as desktop)");
  // The whole payroll-basis hook stays off, not just its labour call: with payroll:read it adds its own second set of the shared
  // requests (workers, hours, holidays, pay rules); without it those are asked once, by the section alone.
  const withPayroll = await render({ perms: ["workers:read", "payslips:read", "payroll:read"] });
  const count = (rs, prefix) => rs.filter((u) => u.startsWith(prefix)).length;
  assert.equal(count(r.requests, "/api/pay-rules"), 1);
  assert.equal(count(withPayroll.requests, "/api/pay-rules"), 2);
  assert.ok(r.requests.length < withPayroll.requests.length);
});

test("permissions still loading: a loading state and no data requests", async () => {
  const r = await render({ loadingPerms: true });
  assert.match(r.text, /Loading labor cost/);
  assert.equal(r.labourAsked, false);
  assert.ok(!r.requests.some((u) => u.startsWith("/api/workers") || u.startsWith("/api/working-hour-entries")), `no data fetched before permissions are known: ${r.requests.join(", ")}`);
});

test("no workers / payslips permission: the locked card and no data requests", async () => {
  for (const perms of [[], ["workers:read"], ["payslips:read", "payroll:read"]]) {
    const r = await render({ perms });
    assert.equal(r.labourAsked, false, `[${perms}] no labour request`);
    assert.ok(!r.requests.some((u) => u.startsWith("/api/workers") || u.startsWith("/api/working-hour-entries")), `[${perms}] no data request: ${r.requests.join(", ")}`);
    assert.ok(!/Loading labor cost/.test(r.text), `[${perms}] denied, not loading`);
  }
});
