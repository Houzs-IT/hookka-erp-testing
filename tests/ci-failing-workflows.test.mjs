// ---------------------------------------------------------------------------
// ci-failing-workflows.test.mjs — a workflow that has been failing for weeks
// must be impossible to miss.
//
// The daily Postgres backup failed 20 times in a row — EVERY run in its visible
// history — and nobody noticed, because there were no automated backups at all
// and the only place that would have shown it could not.
//
// The list holds the latest ~20 runs. Hookka runs Keep-DB-warm, the scan
// sweep, mail sync, the audit-DLQ replay and the agent heartbeat on tight
// schedules, so a once-a-day job's failure is pushed out of that window within
// MINUTES. The panel was green while the backups were gone.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/api/routes/admin-health.ts", "utf8");
const details = readFileSync("src/api/lib/health-details.ts", "utf8");
const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");

test("failures are queried directly, not scavenged from the recent list", () => {
  assert.match(
    route,
    /actions\/runs\?status=failure&per_page=50/,
    "a failures-only query is the only way a daily job survives the 5-minute crons",
  );
  assert.match(route, /consecutive/, "one failure this morning != failing for weeks");
});

const answers = async (byUrl) => {
  const { register } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  register("./tests/_alias-loader.mjs", pathToFileURL("./"));
  const { readGithubRuns } = await import("../src/api/routes/admin-health.ts");
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => byUrl(String(url));
  try { return await readGithubRuns({ GITHUB_TOKEN: "not-a-real-key" }); } finally { globalThis.fetch = real; }
};
const made = (id, name, conclusion, day) => ({ workflow_id: id, name, status: "completed", conclusion, run_started_at: `2026-12-${day}T23:00:00Z` });

test("a daily job is judged by its own last result, not by whether it is among the newest runs", async () => {
  // None of the three is in the newest list: the 5-minute job fills it.
  const got = await answers((url) => {
    const list = url.includes("status=failure") ? [made(1, "Nightly", "failure", 20), made(2, "Backup", "failure", 30), made(3, "Blocked", "failure", 10), made(2, "Backup", "failure", 29)]
      : url.includes("/workflows/1/") ? [made(1, "Nightly", "cancelled", 31), made(1, "Nightly", "success", 30), made(1, "Nightly", "failure", 20)]
      : url.includes("/workflows/2/") ? [made(2, "Backup", "failure", 30), made(2, "Backup", "failure", 29), made(2, "Backup", "success", 28), made(2, "Backup", "failure", 12)]
      : url.includes("/workflows/3/") ? null
      : [made(9, "Keep warm", "success", 31)];
    return list ? Response.json({ workflow_runs: list }) : new Response("{}", { status: 500 });
  });
  assert.deepEqual(got.failing.map((w) => [w.name, w.consecutive, w.since.slice(0, 10)]), [["Backup", 2, "2026-12-29"]]);
  assert.deepEqual(got.unread, ["Blocked"], "not read is not the same as working");

  const { backupsSection } = await import("../src/api/lib/health-details.ts");
  const cancelled = { name: "Blocked", status: "completed", conclusion: "cancelled", at: "2027-01-01T00:00:00Z" };
  const rows = backupsSection(new Map(), {}, { ...got, runs: [...got.runs, cancelled] }, "2027-01-01T00:00:00Z").rows;
  assert.deepEqual(rows.filter((r) => r.name === "Blocked").map((r) => r.status), ["not_measured"], "a cancelled run does not turn it green");
});

test("the failures-only call can never break the main panel", () => {
  const block = route.slice(route.indexOf("let failing: FailingWorkflow[] = []"));
  assert.match(block.slice(0, 2200), /\} catch \{/, "must be best-effort");
});

test("IT Support is told of it with the report: how long it has been failing", () => {
  assert.match(details, /for \(const w of failing\.values\(\)\)/, "on the list even when its last run is long ago");
  assert.match(details, /Failed \$\{counted\(w\.consecutive, "time"\)\}\$\{w\.since \? ` since /);
});

test("a manual re-run actually deploys", () => {
  // It was `push` only, so a manual dispatch built, tested, then SKIPPED the
  // deploy — which is how a staging merge that produced no push run at all left
  // staging undeployed with no way to kick it but an empty commit.
  assert.match(
    deploy,
    /if: github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'/,
  );
});

test("a key GitHub refuses does not blind the page: the public repository is asked without it", async () => {
  const { register } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  register("./tests/_alias-loader.mjs", pathToFileURL("./"));
  const { readGithubRuns } = await import("../src/api/routes/admin-health.ts");
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, { headers }) => {
    asked.push([String(url), "Authorization" in headers]);
    if (headers.Authorization) return new Response("{}", { status: 401 });
    return Response.json({ workflow_runs: [{ id: 1, name: "Backup", status: "completed", conclusion: "success", created_at: "2027-01-01T00:00:00Z" }] });
  };
  try {
    const got = await readGithubRuns({ GITHUB_TOKEN: "not-a-real-key" });
    assert.equal(got.error, undefined);
    assert.equal(got.runs[0].name, "Backup");
    assert.deepEqual(got.failing, []);
    assert.ok(asked.every(([url]) => url.includes("/Houzs-IT/hookka-erp-testing/") && url.includes("branch=main")));
    assert.equal(asked.filter(([, key]) => key).length, 2);
    assert.equal(asked.filter(([, key]) => !key).length, 2);

    globalThis.fetch = async (url) => (String(url).includes("status=failure") ? new Response("{}", { status: 403 }) : Response.json({ workflow_runs: [] }));
    const half = await readGithubRuns({ GITHUB_TOKEN: "not-a-real-key" });
    assert.ok(half.error, "a list of failures that was not read must not look like no failures");
  } finally {
    globalThis.fetch = real;
  }
});

test("a job that works again is kept for an hour; one that still fails is asked again every time", async () => {
  const { stillFailing } = await import("../src/api/routes/admin-health.ts");
  const kept = new Map();
  const cache = { match: async (r) => kept.get(r.url)?.clone(), put: async (r, res) => void kept.set(r.url, res) };
  const real = globalThis.fetch;
  let now = "failure", asked = 0;
  globalThis.fetch = async () => { asked++; return Response.json({ workflow_runs: [made(1, "Nightly", now, 30)] }); };
  const look = async () => (await stillFailing([made(1, "Nightly", "failure", 20)], "o/r", "k", cache)).failing.length;
  try {
    assert.deepEqual([await look(), asked], [1, 1]);
    now = "success";
    assert.deepEqual([await look(), asked], [0, 2], "the next good run ends it at once");
    assert.deepEqual([await look(), asked], [0, 2], "kept");
  } finally {
    globalThis.fetch = real;
  }
});
