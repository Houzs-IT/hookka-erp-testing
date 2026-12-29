// Shipment details of a goods receipt on real Postgres (made-up data): emptied means empty,
// not sent means untouched, and the costs are never emptied by it.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { shipmentBody } from "../../src/lib/grn-shipment.ts";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const blank = { shipping_method: "", carrier_name: "", tracking_number: "", container_number: "", expected_arrival: "", actual_arrival: "", customs_status: "", customs_clearance_date: "" };

test("a carrier and a date can be taken out again; what is not sent stays", async () => {
  run("INSERT INTO grns (id, grn_number, status) VALUES ('g1', 'GRN-T-001', 'DRAFT')");
  const put = async (body) => {
    const r = await call("PUT", "/api/grn/g1/arrival", body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data;
  };
  const state = (await call("GET", "/api/grn/g1")).body.data.arrival_state;
  let g = await put({ ...shipmentBody(state, { ...blank, shipping_method: "SEA", carrier_name: "Wrong Line", expected_arrival: "2026-05-01" }), shipped_date: "2026-04-01", shipping_cost_sen: 500 });
  assert.deepEqual([g.shipping_method, g.carrier_name, g.expected_arrival, g.shipping_cost_sen], ["SEA", "Wrong Line", "2026-05-01", 500]);
  g = await put(shipmentBody(state, { ...blank, shipping_method: "SEA" }));
  assert.deepEqual([g.shipping_method, g.carrier_name, g.expected_arrival, g.shipped_date, g.shipping_cost_sen], ["SEA", null, null, "2026-04-01", 500]);
  g = await put({ arrival_state: state });
  assert.deepEqual([g.shipping_method, g.shipped_date], ["SEA", "2026-04-01"]);
});
