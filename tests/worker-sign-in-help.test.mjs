// ---------------------------------------------------------------------------
// Worker sign-in: the employee number is understood with or without EMP- and
// zeros (only when it can mean one person), and a new PIN lifts the block.
// In-memory fakes only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const app = (await import("../src/api/routes/worker-auth.ts")).default;
const { hashPin } = await import("../src/api/lib/auth-utils.ts");
const { canonEmp, empNoKey } = await import("../src/lib/emp-no.ts");

async function world(empNos, mustReset = false) {
  const pin = await hashPin("123456");
  const workers = empNos.map((empNo, i) => ({ id: `w${i}`, empNo, name: empNo, departmentCode: "FAB_CUT", phone: "012-345 6789", status: "ACTIVE" }));
  const db = {
    prepare(sql) {
      let bound = [];
      const st = {
        bind(...a) { bound = a; return st; },
        async first() {
          if (/FROM workers WHERE LOWER\(empNo\)/.test(sql)) return workers.find((w) => w.empNo.toLowerCase() === String(bound[0]).toLowerCase()) ?? null;
          if (/FROM workers WHERE id = \?/.test(sql)) return workers.find((w) => w.id === bound[0]) ?? null;
          if (/FROM worker_pins/.test(sql)) return { workerId: bound[0], pin, must_reset: mustReset };
          return null;
        },
        async all() { return { results: /FROM workers/.test(sql) ? workers : [] }; },
        async run() { return { success: true }; },
      };
      return st;
    },
  };
  const kv = new Map();
  const env = {
    SESSION_CACHE: {
      get: async (k) => kv.get(k) ?? null,
      put: async (k, v) => void kv.set(k, v),
      delete: async (k) => void kv.delete(k),
    },
  };
  const hono = new Hono();
  hono.use("*", async (c, next) => { c.set("DB", db); await next(); });
  hono.route("/", app);
  const post = async (path, body) => {
    const res = await hono.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    return { status: res.status, body: await res.json() };
  };
  return { post, kv };
}

test("the number is read with or without EMP- and zeros", async () => {
  const w = await world(["EMP-088"]);
  for (const typed of ["EMP-088", "emp88", "88", "0088", "EMP-0088"]) {
    const r = await w.post("/login", { empNo: typed, pin: "123456" });
    assert.equal(r.body.worker?.empNo, "EMP-088", typed);
  }
  assert.equal(canonEmp("88"), "EMP-088");
  assert.equal(empNoKey("OSC-001"), "OSC1");
});

test("an exact number wins, and a short form two people share matches neither", async () => {
  const w = await world(["EMP-088", "EMP-0088"]);
  assert.equal((await w.post("/login", { empNo: "EMP-0088", pin: "123456" })).body.worker.empNo, "EMP-0088");
  assert.equal((await w.post("/login", { empNo: "88", pin: "123456" })).status, 401);
});

test("every spelling shares one block, and a new PIN lifts it", async () => {
  // An old PIN that must be replaced, so the reset step applies.
  const w = await world(["EMP-088"], true);
  for (let i = 0; i < 10; i++) await w.post("/login", { empNo: i % 2 ? "88" : "EMP-088", pin: "000000" });
  assert.equal((await w.post("/login", { empNo: "0088", pin: "123456" })).status, 429);
  assert.equal((await w.post("/reset-pin", { empNo: "88", phoneLast4: "6789", newPin: "123456" })).body.success, true);
  assert.equal((await w.post("/login", { empNo: "EMP-088", pin: "123456" })).status, 200);
});
