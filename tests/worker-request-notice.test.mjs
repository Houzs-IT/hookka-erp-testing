// Who hears about a request from the worker's phone (src/api/lib/worker-request-notice.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

const N = await import("../src/api/lib/worker-request-notice.ts");

const user = (id, role) => ({ id, email: `${id}@zz.test`, role, orgId: "hookka" });
const OFFICE = [user("hr", "HR"), user("office", "OFFICE"), user("sales", "SALES"), user("boss", "SUPER_ADMIN")];

function ctx(users, managerKey) {
  const db = {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: /FROM users/.test(sql) ? users : [] }),
        first: async () => (/FROM org_reporting/.test(sql) && managerKey ? { manager_key: managerKey } : null),
      };
      return stmt;
    },
  };
  return { var: { DB: db }, env: {} };
}

const ids = async (users, managerKey) => (await N.requestDeciders(ctx(users, managerKey), "w1", "leaves", "update")).map((u) => u.id);

test("a manager on the chart who may decide is the only one asked", async () => {
  assert.deepEqual(await ids(OFFICE, "user:hr"), ["hr"]);
});

test("no manager, or one who may not decide: everybody who holds the permission, never the admins beside them", async () => {
  assert.deepEqual(await ids(OFFICE, null), ["hr", "office"]);
  assert.deepEqual(await ids(OFFICE, "user:sales"), ["hr", "office"]);
  assert.deepEqual(await ids(OFFICE, "worker:w2"), ["hr", "office"]);
});

test("admins are asked only when nobody else holds the permission", async () => {
  assert.deepEqual(await ids([user("sales", "SALES"), user("boss", "SUPER_ADMIN")], null), ["boss"]);
});

test("the words", () => {
  assert.equal(N.dayRange("2027-01-05", "2027-01-07"), "5 to 7 Jan");
  assert.equal(N.dayRange("2027-01-05", "2027-01-05"), "5 Jan");
  assert.equal(N.dayRange("2027-01-30", "2027-02-02"), "30 Jan to 2 Feb");
  assert.equal(N.leaveWords("ANNUAL"), "annual leave");
  assert.equal(N.decisionWords("annual leave 5 to 7 Jan", false, "Busy week."), "Your annual leave 5 to 7 Jan was not approved: Busy week.");
});

test("the worker hears once, when the leave moves to approved or refused", () => {
  const leave = { status: "PENDING", type: "ANNUAL", startDate: "2027-01-05", endDate: "2027-01-07", reason: "family" };
  assert.equal(N.leaveDecisionMessage(leave, { ...leave, status: "APPROVED" }), "Your annual leave 5 to 7 Jan was approved.");
  // the worker's own reason is not read back to them as the refusal
  assert.equal(N.leaveDecisionMessage(leave, { ...leave, status: "REJECTED" }), "Your annual leave 5 to 7 Jan was not approved.");
  assert.equal(N.leaveDecisionMessage(leave, { ...leave, endDate: "2027-01-08" }), null);
  const approved = { ...leave, status: "APPROVED" };
  assert.equal(N.leaveDecisionMessage(approved, approved), null);
});
