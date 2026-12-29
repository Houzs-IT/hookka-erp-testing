// "How long a scan takes" on System Health: the phones' own times, iPhone and Android apart.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { phoneKind, SCAN_METRICS, scanTimes } from "../src/lib/scan-times.ts";
import { readScanTimes } from "../src/api/lib/scan-times-read.ts";
import { buildHealthReport } from "../src/api/lib/health-hub.ts";
import feRum from "../src/api/routes/fe-rum.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; SM-A165F) Chrome/143 Mobile";
const many = (phone, metric, all) => all.map((ms) => ({ phone, metric, ms }));

test("the phone is told from its browser", () => {
  assert.deepEqual([IPHONE, ANDROID, "Windows NT 10.0", undefined].map(phoneKind), ["iPhone", "Android", "Other", "Other"]);
});

test("each step has the middle and the slow value of the day, per kind of phone", () => {
  const t = scanTimes("2026-12-28", [
    ...many("iPhone", "scan_post_ms", [900, 100, 200, 300, 400, 500, 600, 700, 800, 5000]),
    ...many("iPhone", "scan_cam_ms", [700]), ...many("iPhone", "scan_gave_up_ms", [9000]),
    ...many("", "scan_cam_ms", [400]),
  ]);
  assert.deepEqual(t.phones.map((p) => [p.phone, p.opened, p.gaveUp, p.gaveUpMs]), [["iPhone", 1, 1, 9000], ["Other", 1, 0, 0]]);
  const saved = t.phones[0].steps.find((s) => s.metric === "scan_post_ms");
  assert.deepEqual([saved.count, saved.usualMs, saved.slowMs], [10, 600, 5000]);
  assert.deepEqual(scanTimes("2026-12-28", []).phones, []);
});

test("only the scan steps of that Malaysian day are asked for", async () => {
  let asked = "";
  const t = await readScanTimes(async (sql) => ((asked = sql), { data: [{ metric: "scan_cam_ms", phone: "Android", ms: "812.4" }] }), "2026-12-28");
  assert.match(asked, /timestamp >= toDateTime\('2026-12-27 16:00:00'\) AND timestamp < toDateTime\('2026-12-28 16:00:00'\)/);
  for (const m of SCAN_METRICS) assert.ok(asked.includes(`'${m}'`));
  assert.equal(t.phones[0].steps[0].usualMs, 812);
  await assert.rejects(readScanTimes(async () => ({}), "2026-12-28') OR 1=1 --"));
});

test("every scan step a phone reports has its place, and is stored with the kind of phone", async () => {
  const sent = ["src/lib/scan/use-scan-camera.ts", "src/pages/worker/scan-clock.ts"].flatMap((f) => [...readFileSync(f, "utf8").matchAll(/"(scan_\w+_ms)"/g)].map((m) => m[1]));
  // Look-up and saving are shown one by one; their sum is not a step.
  for (const m of new Set(sent)) assert.ok(m === "scan_total_ms" || SCAN_METRICS.includes(m), m);
  const rows = [];
  const res = await feRum.request("/event", {
    method: "POST", headers: { "content-type": "application/json", "user-agent": IPHONE },
    body: JSON.stringify({ events: [{ kind: "perf", route: "/worker/scan", metric: "scan_post_ms", value: 640, ts: 1 }] }),
  }, { ERP_METRICS: { writeDataPoint: (p) => rows.push(p) } });
  assert.ok(res.ok);
  assert.equal(rows[0].blobs[3], "iPhone");
});

test("the report to the IT Hub warns when saving is slow or most cameras read nothing", () => {
  const check = (scanTimesNow) => buildHealthReport({
    db: { ok: true, latency_ms: 5 }, emails: null, history: null, scans: null, goodsLeft: null, dbSizeBytes: null, banner: null, endpoints: null, slowTimes: null, problems: [], scanTimes: scanTimesNow,
  }, "2026-12-28T04:00:00.000Z").checks.find((c) => c.key === "scan_times");
  const day = (saveMs, gaveUp) => scanTimes("2026-12-28", [...many("Android", "scan_cam_ms", Array(30).fill(500)), ...many("Android", "scan_post_ms", Array(30).fill(saveMs)), ...many("Android", "scan_gave_up_ms", Array(gaveUp).fill(4000))]);
  assert.equal(check(null), undefined);
  assert.equal(check(day(800, 2)).status, "ok");
  assert.equal(check(day(4000, 2)).status, "warning");
  assert.equal(check(day(800, 15)).status, "warning");
  assert.match(check(day(800, 2)).detail, /Android: camera opens 0\.5 s/);
});
