// ---------------------------------------------------------------------------
// ci-failing-workflows.test.mjs — a workflow that has been failing for weeks
// must be impossible to miss.
//
// The daily Postgres backup failed 20 times in a row — EVERY run in its visible
// history — and nobody noticed, because there were no automated backups at all
// and the only place that would have shown it could not.
//
// /admin/health lists the latest ~20 runs. Hookka runs Keep-DB-warm, the scan
// sweep, mail sync, the audit-DLQ replay and the agent heartbeat on tight
// schedules, so a once-a-day job's failure is pushed out of that window within
// MINUTES. The panel was green while the backups were gone.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/api/routes/admin-health.ts", "utf8");
const page = readFileSync("src/pages/admin/health.tsx", "utf8");
const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");

test("failures are queried directly, not scavenged from the recent list", () => {
  assert.match(
    route,
    /actions\/runs\?status=failure&per_page=50/,
    "a failures-only query is the only way a daily job survives the 5-minute crons",
  );
  assert.match(route, /consecutive/, "one failure this morning != failing for weeks");
});

test("a workflow that has since gone green is not reported as failing", () => {
  // Otherwise the banner stays red forever and gets ignored, which is the same
  // failure mode by a different route.
  assert.match(route, /latestByName\.get\(w\.name\) \?\? "failure"\) === "failure"/);
});

test("the failures-only call can never break the main panel", () => {
  const block = route.slice(route.indexOf("let failing: FailingWorkflow[] = []"));
  assert.match(block.slice(0, 2200), /\} catch \{/, "must be best-effort");
});

test("the health page shows it, with how long it has been failing", () => {
  assert.match(page, /failing\?\.length \?\? 0\) > 0/);
  assert.match(page, /consecutive failure/);
  assert.match(page, /oldest seen/);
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
    assert.deepEqual(asked.map(([, key]) => key), [true, false, true, false]);

    globalThis.fetch = async (url) => (String(url).includes("status=failure") ? new Response("{}", { status: 403 }) : Response.json({ workflow_runs: [] }));
    const half = await readGithubRuns({ GITHUB_TOKEN: "not-a-real-key" });
    assert.ok(half.error, "a list of failures that was not read must not look like no failures");
  } finally {
    globalThis.fetch = real;
  }
});
