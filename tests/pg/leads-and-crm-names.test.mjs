// The Sales Pipeline page and the customer's contact history read est_value_sen,
// next_follow_up … : on real Postgres their routes must answer under those names (made-up data).
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);

test("a lead comes back with its value, follow-up day and products, and an edit keeps them", async () => {
  const made = await call("POST", "/api/sales-leads", { name: "Lead A", estValueSen: 250000, nextFollowUp: "2026-12-31" });
  assert.equal(made.status < 300, true, JSON.stringify(made.body));
  const id = made.body.data.id;
  const lead = (await call("GET", "/api/sales-leads")).body.data.find((l) => l.id === id);
  assert.deepEqual([Number(lead.est_value_sen), Number(lead.estValueSen), lead.next_follow_up], [250000, 250000, "2026-12-31"]);
  assert.equal(Number((await call("GET", `/api/sales-leads/${id}`)).body.data.est_value_sen), 250000);
  const sku = await call("POST", "/api/sales-leads/lead-products", { leadId: id, productCode: "STOOL-A", productName: "Stool", priceSen: 9900 });
  assert.equal(sku.status < 300, true, JSON.stringify(sku.body));
  const [p] = (await call("GET", `/api/sales-leads/lead-products?leadId=${id}`)).body.data;
  assert.deepEqual([p.product_code, p.product_name, Number(p.price_sen)], ["STOOL-A", "Stool", 9900]);
});

test("a contact and a call of a customer come back under the names the page reads", async () => {
  run("INSERT INTO customers (id, code, name, org_id) VALUES ('c1', '300-X1', 'Shop A', 'hookka')");
  const contact = await call("POST", "/api/customer-crm/contacts", { customerId: "c1", name: "Ann", isPrimary: true });
  assert.equal(contact.status < 300, true, JSON.stringify(contact.body));
  assert.equal(Number((await call("GET", "/api/customer-crm/contacts?customerId=c1")).body.data[0].is_primary), 1);
  const act = await call("POST", "/api/customer-crm/activities", { customerId: "c1", activityType: "CALL", detail: "Asked for prices", nextFollowUp: "2026-12-31", followUpTopic: "Prices" });
  assert.equal(act.status < 300, true, JSON.stringify(act.body));
  const [a] = (await call("GET", "/api/customer-crm/activities?customerId=c1")).body.data;
  assert.deepEqual([a.activity_type, a.next_follow_up, a.follow_up_topic], ["CALL", "2026-12-31", "Prices"]);
  assert.match(a.occurred_at, /^\d{4}-\d{2}-\d{2}$/);
});
