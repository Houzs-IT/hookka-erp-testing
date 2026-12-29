// A new packing list puts its lorry and driver on every delivery order, on the
// desktop and on the phone (HK-0225).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { saveTruckOnOrders } from "../src/lib/do-truck.ts";

const truck = { providerId: "p1", vehicleId: "v1", driverId: null };
const orders = [1, 2, 3, 4].map((n) => ({ id: `do/${n}`, doNo: `DO-${n}` }));

test("all orders are sent before the first answer; the ones not saved are named in order", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", (url, init) => new Promise((answer, fail) => { sent.push({ url, init, answer, fail }); }));
  const saving = saveTruckOnOrders(orders, truck);
  assert.deepEqual(sent.map((r) => r.url), [1, 2, 3, 4].map((n) => `/api/delivery-orders/do%2F${n}`));
  for (const { init } of sent) {
    assert.equal(init.method, "PUT");
    assert.deepEqual(JSON.parse(init.body), truck);
  }
  sent[3].fail(new Error("offline"));
  sent[2].answer(new Response("{}"));
  sent[1].answer(new Response("{}", { status: 409 }));
  sent[0].answer(new Response("{}"));
  assert.deepEqual(await saving, ["DO-2", "DO-4"]);
});

test("desktop and phone both save through it", () => {
  for (const [file, uses] of [["src/pages/delivery/index.tsx", 2], ["src/pages/m/screens/delivery/DeliverySheets.tsx", 1]]) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.equal(src.match(/await saveTruckOnOrders\(/g)?.length, uses, file);
  }
});
