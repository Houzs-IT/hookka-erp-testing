// ---------------------------------------------------------------------------
// worker-kpi-screens.mjs — screenshots of the worker-KPI screens on the local
// dev server, with every /api call answered from the demo fixtures written by
// worker-kpi-fixtures.mjs. Nothing reaches a real backend or database.
//
//   node scripts/demo/worker-kpi-screens.mjs <fixturesDir> <outDir> [baseUrl]
//
// Needs Playwright (PLAYWRIGHT_MODULE=path to its index.mjs) and a Chromium
// (CHROME_PATH), because the repo does not depend on Playwright.
// ---------------------------------------------------------------------------
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [fixDir, outDir, base = "http://localhost:5199"] = process.argv.slice(2);
mkdirSync(resolve(outDir), { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const fx = (name) => JSON.parse(readFileSync(join(fixDir, `${name}.json`), "utf8"));

function answer(url) {
  const u = new URL(url);
  const p = u.pathname;
  if (p === "/api/users") return fx("users");
  if (p === "/api/departments") return fx("departments");
  if (p === "/api/kpi/library") return fx("kpi-library");
  if (p === "/api/kpi/people") return fx("kpi-people");
  if (p === "/api/kpi/people/workers") return fx("kpi-people-workers");
  if (p === "/api/kpi/workers") return fx("kpi-workers");
  const w = /^\/api\/kpi\/workers\/(W\d+)$/.exec(p);
  if (w && existsSync(join(fixDir, `kpi-worker-${w[1]}.json`))) return fx(`kpi-worker-${w[1]}`);
  if (p === "/api/kpi/users/u-chee") return fx("kpi-user-chee");
  // The signed-in owner carries no KPI of their own in the demo.
  if (p === "/api/kpi/me") {
    return { success: true, data: { period: "2026-11", locked: false, lines: [], rawScore: null, score: null, gateFailed: false, gateCap: 60, weightMeasured: 0, weightUnbuilt: 0 } };
  }
  if (p.startsWith("/api/auth/me")) return { success: true, data: { id: "u-admin", role: "SUPER_ADMIN", displayName: "Owner", email: "owner@example.com" } };
  return { success: true, data: [] };
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const user = { id: "u-admin", email: "owner@example.com", displayName: "Owner", role: "SUPER_ADMIN", orgId: "hookka" };

async function session(viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addInitScript((u) => {
    try { sessionStorage.setItem("hookka_auth", JSON.stringify({ user: u })); } catch { /* ignore */ }
  }, user);
  // Only the backend's /api/*, never Vite's own /src/api/* modules.
  await ctx.route((url) => url.pathname.startsWith("/api/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(route.request().url())) }),
  );
  return ctx.newPage();
}

async function shot(page, name) {
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(outDir, `${name}.png`), fullPage: true });
  console.log("saved", name, page.url());
}

for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const page = await session(viewport);
  await page.goto(`${base}/kpi`, { waitUntil: "networkidle" });
  // The fixtures are November 2026; show that month in the picker too.
  await page.locator("select").first().selectOption("2026-11");

  // 1. Library: pick a worker KPI, assign to a department.
  await page.getByText("Attendance and punctuality", { exact: true }).first().click();
  await page.getByText("Personal production efficiency", { exact: true }).first().click();
  await page.getByRole("tab", { name: "Factory employees" }).click();
  await page.getByText(/^All of Fabric Sewing/).click();
  await page.getByRole("button", { name: /Factory · Upholstery/ }).click();
  await page.getByText("Ahmad Faiz", { exact: false }).last().click();
  await shot(page, `${label}-1-assign-by-department`);

  // 2. People: factory employees by department.
  await page.getByRole("button", { name: "People", exact: true }).click();
  await page.getByText("Factory employees", { exact: true }).waitFor();
  await shot(page, `${label}-2-people-factory`);

  // 3. Card dropdown with the Factory groups (expanded so the groups show).
  await page.getByRole("button", { name: "My KPI", exact: true }).click();
  const select = page.locator("select").nth(1);
  await select.evaluate((el) => { el.size = 18; el.style.height = "auto"; });
  await shot(page, `${label}-3-dropdown-factory-groups`);

  // 4. A worker's card.
  await select.selectOption("worker:W1");
  await select.evaluate((el) => { el.size = 1; });
  await page.getByText("Personal production efficiency").first().waitFor();
  await shot(page, `${label}-4-worker-card`);
  await page.context().close();
}
await browser.close();
