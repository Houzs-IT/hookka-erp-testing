// A list or export that stops short says so, and a count never comes from a
// cut list. All rows here are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);

const { fetchAllPages, ExportCutError } = await load("src/lib/fetch-all-pages.ts");
const { humanizeError } = await load("src/lib/humanize-error.ts");
const { collectComplianceData } = await load("src/api/lib/compliance-report.ts");
const { default: files } = await load("src/api/routes/files.ts");
const { default: history } = await load("src/api/routes/assistant-history.ts");

const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, resourceType: "demo" }));
const pages = (total, withTotal = true) => async (u) => {
  const q = new URL(u, "http://x").searchParams;
  const page = Number(q.get("page")), limit = Number(q.get("limit"));
  const left = Math.max(0, total - (page - 1) * limit);
  return { data: new Array(Math.min(limit, left)).fill(1), ...(withTotal ? { total } : {}) };
};

test("an export past the page guard fails with plain words instead of a short file", async () => {
  await assert.rejects(fetchAllPages("/api/demo", 500, pages(100_001)), (e) => {
    assert.ok(e instanceof ExportCutError);
    assert.equal(e.message, "Export stopped at 100000 of 100001 rows. Narrow the filter and export again.");
    // What the toast and the export's own error line print.
    assert.equal(humanizeError(e, "fallback"), e.message);
    return true;
  });
});

test("exactly the guard's worth of rows is a whole export", async () => {
  assert.equal((await fetchAllPages("/api/demo", 500, pages(100_000))).length, 100_000);
});

test("a server that sends no total still stops at the guard", async () => {
  assert.equal((await fetchAllPages("/api/demo", 500, pages(200_000, false))).length, 100_000);
});

function get(app, path, n) {
  const db = {
    prepare: (sql) => {
      const st = {
        bind: () => st,
        all: async () => {
          const limit = Number(/LIMIT (\d+)\s*$/.exec(sql)?.[1] ?? n);
          return { results: rows(Math.min(n, limit)) };
        },
        first: async () => null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
      };
      return st;
    },
    batch: async () => [],
  };
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "user-1");
    await next();
  });
  parent.route("/", app);
  return parent.request(path, {}, {});
}

for (const [name, app, cap] of [["files", files, 500], ["assistant history", history, 200]]) {
  test(`${name}: ${cap + 1} rows come back as ${cap} with the cut reported`, async () => {
    const res = await get(app, "/", cap + 40);
    assert.equal(res.headers.get("X-List-Truncated"), String(cap));
    assert.equal((await res.json()).data.length, cap);
  });
  test(`${name}: ${cap} rows are whole and unflagged`, async () => {
    const res = await get(app, "/", cap);
    assert.equal(res.headers.get("X-List-Truncated"), null);
    assert.equal((await res.json()).data.length, cap);
  });
}

test("the daily report counts pending time adjustments in SQL, not from the listed 500", async () => {
  const db = (pending) => ({
    prepare: (sql) => {
      const st = {
        bind: () => st,
        all: async () => {
          if (!/FROM worker_nonprod_requests/.test(sql)) return { results: [] };
          if (/COUNT\(\*\)/.test(sql)) return { results: [{ n: pending }] };
          return { results: rows(Math.min(pending, 500)) };
        },
        first: async () => null,
      };
      return st;
    },
  });
  for (const n of [3, 500, 731]) {
    const d = await collectComplianceData(db(n), "2026-08-14");
    assert.equal(d.counts.pendingTimeAdjustments, n);
    assert.equal(d.counts.total, n);
    assert.equal(d.groups.pendingTimeAdjustments.length, Math.min(n, 500));
  }
});
