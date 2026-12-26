// GET /api/qc-pending?days=N sends only the slots the Pending tab shows. The
// server's cut and the page's rule over it must equal the rule over the full list.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import app from "../src/api/routes/qc-pending.ts";
import { sliceSlotGroups, windowSlots } from "../src/lib/qc-slot-window.ts";

const slotRows = [];
for (let back = 0; back < 21; back += 1) {
  const day = new Date(Date.parse("2026-08-21T00:00:00Z") - back * 86400000).toISOString().slice(0, 10);
  for (const hour of ["04", "08"]) {
    slotRows.push({ id: `${day}-${hour}`, scheduledSlotAt: `${day}T${hour}:00:00.000Z`, status: back % 3 ? "PENDING" : "IN_PROGRESS" });
  }
}
// three older weeks, so that 30 days has something left to hide
for (let i = 0; i < 3; i += 1) {
  slotRows.push({ id: `old-${i}`, scheduledSlotAt: `2026-06-0${3 - i}T04:00:00.000Z`, status: "PENDING" });
}
const noSlot = [
  { id: "none-1", scheduledSlotAt: null, status: "PENDING" },
  { id: "none-2", scheduledSlotAt: null, status: "IN_PROGRESS" },
];

async function get(rows, query) {
  const asked = [];
  const DB = {
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...a) { bound = a; return stmt; },
        async all() {
          if (/FROM qc_inspection_items/.test(sql)) {
            asked.push(...bound);
            return { results: [] };
          }
          return { results: rows.map((r) => ({ ...r })) };
        },
      };
      return stmt;
    },
  };
  const parent = new Hono();
  parent.use("*", async (c, next) => { c.set("DB", DB); c.set("userRole", "SUPER_ADMIN"); await next(); });
  parent.route("/", app);
  const res = await parent.request(`/${query}`);
  assert.equal(res.status, 200);
  return { body: await res.json(), asked };
}

// What the page did before: group the full list, measure from the first group.
function oldPageRule(rows, days) {
  const out = new Map();
  for (const i of rows) {
    const key = i.scheduledSlotAt || "no-slot";
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(i);
  }
  const grouped = [...out.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  return sliceSlotGroups(grouped, days, grouped.length ? String(grouped[0][0]).slice(0, 10) : "");
}

const shape = (shown) => shown.map(([slot, list]) => [slot || "no-slot", list.map((r) => r.id)]);

for (const [name, rows] of [["with rows without a slot", [...noSlot, ...slotRows]], ["without them", slotRows]]) {
  for (const days of [7, 30, 0]) {
    test(`?days=${days} ${name}: same slots, ids and counts as the full list`, async () => {
      const want = oldPageRule(rows, days);
      const { body, asked } = await get(rows, `?days=${days}`);
      const page = windowSlots(body.data, days);
      assert.deepEqual(shape(page.shown), shape(want.shown));
      assert.equal(body.window?.hiddenRows ?? page.hiddenRows, want.hiddenRows);
      assert.equal(body.window?.hiddenGroups ?? page.hiddenGroups, want.hiddenGroups);
      assert.deepEqual([...asked].sort(), body.data.map((r) => r.id).sort(), "items only for the shown inspections");
      if (days > 0) {
        assert.equal(body.window.open, rows.length);
        assert.equal(body.window.pending, rows.filter((r) => r.status === "PENDING").length);
        assert.equal(body.window.inProgress, rows.filter((r) => r.status === "IN_PROGRESS").length);
      } else {
        assert.equal(body.window, undefined);
      }
    });
  }
}

test("the 7 day window really is smaller", async () => {
  const { body } = await get(slotRows, "?days=7");
  assert.equal(body.data.length, 14);
  assert.equal(body.window.hiddenRows, slotRows.length - 14);
});

for (const query of ["?days=9", "?days=abc", ""]) {
  test(`"${query}" answers with the full list`, async () => {
    const { body } = await get(slotRows, query);
    assert.equal(body.data.length, slotRows.length);
    assert.equal(body.total, slotRows.length);
    assert.equal(body.window, undefined);
  });
}
