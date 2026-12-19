// A module whose routes are all "normal" but take a request body still needs its
// High-risk switch: callTier() raises such a call to high-risk at run time (money,
// a cancel / void, a deactivate, a list of lines). Owner 2026-12-20: sofa-combos
// and many more showed "no high-risk", so every such change was refused and the
// admin had no switch to allow it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ch = await import("../src/api/lib/mcp-change.ts");
const plan = await import("../src/api/lib/mcp-switch-plan.ts");
const catalog = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));

test("sofa-combos and the money-taking modules now offer High-risk", () => {
  const mods = new Map(ch.catalogModules().map((m) => [m.module, m]));
  for (const name of ["equipment", "fabric-tracking", "goods-in-transit", "maintenance-logs", "rd-team-members", "sofa-combos", "supplier-materials", "three-pl-vehicles"]) {
    assert.ok((mods.get(name)?.high ?? 0) > 0, `${name} has a High-risk switch`);
  }
});

test("a module has the switch exactly when it has a high route or a normal route that takes a body", () => {
  for (const m of ch.catalogModules()) {
    const routes = catalog.routes.filter((r) => r.module === m.module && r.tier !== "never");
    const can = routes.some((r) => r.tier === "high" || (r.bodyKeys ?? []).length > 0);
    assert.equal(m.high > 0, can, m.module);
  }
});

test("only modules with no body to change at all stay Normal-only", () => {
  const none = ch.catalogModules().filter((m) => m.high === 0).map((m) => m.module);
  for (const name of none) {
    const routes = catalog.routes.filter((r) => r.module === name && r.tier !== "never");
    assert.ok(routes.every((r) => (r.bodyKeys ?? []).length === 0), name);
  }
});

test("Full access sets High wherever a module has the switch, and a High switch is accepted for sofa-combos", () => {
  const full = plan.presetSwitches("full");
  for (const m of ch.catalogModules()) assert.equal(full.find((s) => s.module === m.module)?.high, m.high > 0, m.module);
  assert.equal(plan.validateSwitchList([{ module: "sofa-combos", normal: true, high: true }]).ok, true);
});
