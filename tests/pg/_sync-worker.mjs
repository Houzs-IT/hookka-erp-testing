// The other half of _sync.mjs: runs one text at a time and wakes the caller.
import { workerData } from "node:worker_threads";
import postgres from "postgres";
import { pgTestUrl } from "./_url.mjs";

const { port, flag } = workerData;
const open = new Map();
const plain = (from, parse) => ({ to: from[0], from, parse, serialize: String });
const connect = (database) => {
  if (!open.has(database)) {
    open.set(database, postgres(pgTestUrl(database), {
      max: 1, prepare: false, fetch_types: false, onnotice() {},
      // Values as SQLite hands them to the tests: numbers, 0/1 and text.
      types: {
        whole: plain([20], Number), decimal: plain([1700], Number), flag: plain([16], (v) => (v === "t" ? 1 : 0)),
        time: plain([1114, 1184], (v) => new Date(v).toISOString()), day: plain([1082], (v) => v), json: plain([114, 3802], (v) => v),
      },
      // Test rows name only what matters: no foreign keys, and hk_fill() completes the rest.
      connection: { session_replication_role: "replica", "hk.fixture": "on", lock_timeout: 10_000 },
    }));
  }
  return open.get(database);
};

port.on("message", async ({ database, text, close }) => {
  let out;
  try {
    if (close) {
      await open.get(database)?.end({ timeout: 0 });
      open.delete(database);
      out = { results: [] };
    } else {
      const r = await connect(database).unsafe(text).simple();
      const list = r.command === undefined && Array.isArray(r[0]) ? r : [r];
      const last = list[list.length - 1];
      out = { results: (last ?? []).map((row) => ({ ...row })), changes: last?.count ?? 0 };
    }
  } catch (e) {
    out = { failed: true, error: String(e?.message || e), code: e?.code, detail: e?.detail };
  }
  port.postMessage(out);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
