// A small made-up factory in memory for the worker phone routes, in the D1 shape
// they use. It records every row each SELECT returned, so a test can say what a
// page was allowed to read.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node 20: the tests skip */
}
export const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

export const TODAY = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
export const daysAgo = (n) => new Date(Date.now() + 8 * 3600000 - n * 86400000).toISOString().slice(0, 10);

const TABLES = {
  workers: ["id", "empNo", "name", "departmentId", "departmentCode", "departmentCodes", "categories", "position", "phone", "status", "resignedAt", "basicSalarySen", "workingHoursPerDay", "workingDaysPerMonth", "otMultiplier", "is_helper", "isOutsource", "payMode", "dailyRateSen", "efficiencyAllowanceSen", "efficiencyThresholdPct", "leadershipAllowanceSen"],
  worker_tokens: ["token", "workerId", "issuedAt"],
  departments: ["id", "code", "name", "shortName", "isProduction"],
  kv_config: ["key", "value"],
  attendance_records: ["id", "employeeId", "employeeName", "departmentCode", "departmentName", "date", "clockIn", "clockOut", "status", "workingMinutes", "productionTimeMinutes", "efficiencyPct", "overtimeMinutes", "deptBreakdown", "notes", "clockInLat", "clockInLng", "clockOutLat", "clockOutLng", "clockInPhoto", "clockOutPhoto", "after_punch_open", "updated_at"],
  working_hour_entries: ["attendanceId", "workerId", "date", "hours", "departmentCode", "category", "notes"],
  worker_pack_version: ["org_id", "worker_id", "ver"],
  worker_nonprod_requests: ["id", "worker_id", "date", "department_code", "hours", "approved_hours", "status", "kind", "job_card_id"],
  production_orders: ["id", "poNo", "productCode", "productName", "itemCategory", "sizeLabel"],
  job_cards: ["id", "productionOrderId", "departmentCode", "status", "pic1Id", "pic2Id", "completedDate", "estMinutes", "actualMinutes", "productionTimeMinutes", "wipKey", "wipCode", "wipLabel", "wipQty"],
  piece_pics: ["id", "jobCardId", "pieceNo", "pic1Id", "pic2Id"],
  worker_history_snapshot: ["org_id", "cache_key", "data", "built_from"],
};
const toCamel = (s) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

/** `rows`: { table: [row, ...] }. Returns the database the routes get and `read(table)`. */
export function makeDb(rows) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.function("NOW", () => new Date().toISOString());
  for (const [table, cols] of Object.entries(TABLES)) {
    sqlite.exec(`CREATE TABLE ${table} (${cols.join(", ")})`);
    const ins = sqlite.prepare(`INSERT INTO ${table} VALUES (${cols.map(() => "?").join(",")})`);
    for (const r of rows[table] ?? []) ins.run(...cols.map((c) => r[c] ?? null));
  }
  const log = [];
  const prepare = (sql) => {
    // SQLite's default text order is the "C" order; GREATEST is its two-value MAX.
    const lite = sql.replaceAll(' COLLATE "C"', "").replace(/\bGREATEST\(/g, "MAX(");
    let bound = [];
    const api = {
      bind: (...args) => ((bound = args), api),
      async all() {
        // The catalog and the pay rules: empty, so the defaults apply.
        if (/information_schema|pg_indexes|pay_rule_versions|dept_scan_events/.test(sql)) return { results: [] };
        const results = sqlite.prepare(lite).all(...bound)
          .map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [toCamel(k), v])));
        log.push({ sql, results });
        return { results };
      },
      first: async () => (await api.all()).results[0] ?? null,
      // Tables exist already, and the stored copy of a reply is not kept.
      run: async () => ({ success: true }),
    };
    return api;
  };
  return {
    DB: { prepare },
    /** Every row read straight from `table` or answered by a write to it, all statements together. */
    read: (table) => log.filter((l) => new RegExp(`^\\s*(SELECT (\\*|[\\w, ()]+) FROM|UPDATE|INSERT INTO) ${table}\\b`).test(l.sql)).flatMap((l) => l.results),
  };
}

export const WORKERS = ["w1", "w2", "w3"];
const worker = (id, i) => ({ id, empNo: `E${i}`, name: `Worker ${i}`, departmentCode: "FAB_SEW", position: "Operator", status: "ACTIVE", basicSalarySen: 0, workingHoursPerDay: 9, workingDaysPerMonth: 26, otMultiplier: 1.5, is_helper: id === "w3" ? 1 : 0 });

/** 600 cards in every state, date, PIC and piece combination the pages meet. */
export function factory() {
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const people = ["w1", "w1", "w2", "w2", "w3", null, "", "gone"];
  const cards = [];
  const pieces = [];
  for (let i = 0; i < 600; i++) {
    const status = pick(["COMPLETED", "COMPLETED", "COMPLETED", "TRANSFERRED", "IN_PROGRESS", "WAITING", "PAUSED", "BLOCKED"]);
    cards.push({
      id: `jc-${i}`, productionOrderId: `po-${i % 40}`, status,
      departmentCode: pick(["FAB_CUT", "FAB_SEW", "UPHOLSTERY", "PACKING"]),
      pic1Id: pick(people), pic2Id: pick(people),
      // The other states sometimes keep an old date; a date can carry a time.
      completedDate: pick([TODAY, TODAY, `${TODAY}T03:10:00.000Z`, daysAgo(1), `${daysAgo(1)}T15:59:00.000Z`, daysAgo(2), daysAgo(9), daysAgo(40), daysAgo(400), null]),
      estMinutes: pick([0, 15, 40, 95]), productionTimeMinutes: pick([0, 15, 40, 95]), wipQty: pick([null, 1, 2, 4]), wipLabel: `Part ${i % 9}`,
    });
    for (let n = 0; n < pick([0, 0, 1, 2, 3]); n++) pieces.push({ id: pieces.length + 1, jobCardId: `jc-${i}`, pieceNo: n + 1, pic1Id: pick(people), pic2Id: pick(people) });
  }
  return {
    workers: WORKERS.map(worker),
    worker_tokens: WORKERS.map((id) => ({ token: `t-${id}`, workerId: id })),
    departments: ["FAB_CUT", "FAB_SEW", "UPHOLSTERY", "PACKING"].map((code) => ({ code, name: code, isProduction: 1 })).concat({ code: "REPAIR", name: "Repair", isProduction: 0 }),
    production_orders: Array.from({ length: 40 }, (_, i) => ({ id: `po-${i}`, poNo: `SO-TEST-${i}`, productCode: `P${i}`, productName: `Product ${i}`, itemCategory: i % 2 ? "SOFA" : "BEDFRAME", sizeLabel: "K" })),
    job_cards: cards,
    piece_pics: pieces,
  };
}
