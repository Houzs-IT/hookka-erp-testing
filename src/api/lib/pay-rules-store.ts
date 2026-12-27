// ---------------------------------------------------------------------------
// Pay-rule versions — storage + loader.
//
// Columns are deliberately ALL-LOWERCASE: runtime DDL goes through the
// d1-compat adapter whose identifier rewrite only knows the static rename map,
// so unknown camelCase identifiers get folded to lowercase by Postgres anyway
// (BUG-2026-06-11-007). Naming them lowercase from the start keeps DDL, DML
// and SELECT * keys identical — no dual-key reads needed.
// ---------------------------------------------------------------------------
import {
  type PayRuleVersion,
  type PayRulesConfig,
  normalizePayRules,
  resolvePayRulesAsOf,
} from "../../lib/pay-rules";
import { runSelfApply } from "./self-apply";
import { isNoAnswer } from "./supabase-compat";
import { bumpAllWorkers } from "./worker-pack-version";

let _mig = false;
export async function ensurePayRuleVersions(db: D1Database): Promise<void> {
  if (_mig) return;

  await runSelfApply(db, "pay-rule-versions", [
    `CREATE TABLE IF NOT EXISTS pay_rule_versions (
         id TEXT PRIMARY KEY,
         effectivefrom TEXT NOT NULL,
         rulesjson TEXT NOT NULL,
         note TEXT,
         createdat TEXT,
         createdby TEXT
       )`,
  ]);
  // A failed seed is retried on the next call (the flag stays unset) but never
  // breaks the caller: every pay screen loads versions through here.
  try {
    // In this order, each on top of the one before. Usually all are there: one read.
    let versions = await readVersionsFresh(db);
    for (const seed of [seedHoursOnlyRule, seedSundayOtRule, seedHolidayOtRule]) {
      if (await seed(db, versions)) versions = await readVersionsFresh(db);
    }
  } catch (e) {
    console.error("[pay-rules] owner-ruling seed failed, retried on the next call:", e);
    return;
  }
  _mig = true;
}

type Row = {
  id: string;
  effectivefrom: string;
  rulesjson: string;
  note: string | null;
  createdat: string | null;
  createdby: string | null;
};

function toVersion(r: Row): PayRuleVersion {
  let raw: unknown = {};
  try {
    raw = JSON.parse(r.rulesjson || "{}");
  } catch {
    raw = {};
  }
  return {
    id: r.id,
    effectiveFrom: r.effectivefrom,
    rules: normalizePayRules(raw),
    createdAt: r.createdat ?? undefined,
    createdBy: r.createdby ?? null,
    note: r.note ?? null,
  };
}

// Owner ruling 2026-10-08: the hourly rate is day rate ÷ working hours, lunch
// NOT counted (÷26 ÷ 9). The saved 2026-07-01 rule says "hours + lunch" (÷10),
// and a saved rule beats the code default, so the ruling has to be a dated
// rule of its own. It is written once, from 2026-10-01 (October was not paid
// yet; September and earlier keep ÷10), as an ordinary row that the Pay Rules
// panel lists with this note. Once it exists this is a no-op: a later change
// is a newer scheduled rule, never an edit here. BUG-2026-10-08-269.
export const HOURS_ONLY_SEED = {
  id: "prv-owner-20261008-hours-only",
  effectiveFrom: "2026-10-01",
  note: "Owner ruling 2026-10-08: hourly rate = day rate ÷ working hours, lunch not counted. Added automatically on deploy.",
  createdBy: "system",
} as const;

/** The rules the seed writes: whatever is in force on its date (grace, blocks,
 *  multipliers, statutory rates all kept), with only the hour divisor switched
 *  to hours-only. Null when hours-only is already the rule on that date. */
export function hoursOnlySeedRules(versions: PayRuleVersion[]): PayRulesConfig | null {
  const inForce = resolvePayRulesAsOf(versions, HOURS_ONLY_SEED.effectiveFrom);
  if (inForce.hourRateDivisorMode === "hoursOnly") return null;
  return { ...inForce, hourRateDivisorMode: "hoursOnly" };
}

async function readVersionsFresh(db: D1Database): Promise<PayRuleVersion[]> {
  // Read through a batch, not a plain SELECT: this decides pay, and Hyperdrive
  // serves a plain SELECT from its cache (BUG-CLASSES C29).
  const stmt = db.prepare("SELECT * FROM pay_rule_versions");
  const batch = (db as { batch?: D1Database["batch"] }).batch;
  const rows =
    typeof batch === "function"
      ? (((await db.batch([stmt]))[0]?.results ?? []) as Row[])
      : ((await stmt.all<Row>()).results ?? []);
  return rows.map(toVersion);
}

type OwnerSeed = { id: string; effectiveFrom: string; note: string; createdBy: string };

async function writeOwnerSeed(db: D1Database, seed: OwnerSeed, rules: PayRulesConfig, what: string): Promise<void> {
  const res = await db
    .prepare(
      `INSERT INTO pay_rule_versions (id, effectivefrom, rulesjson, note, createdat, createdby)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    )
    .bind(seed.id, seed.effectiveFrom, JSON.stringify(rules), seed.note, new Date().toISOString(), seed.createdBy)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return;
  console.log(`[pay-rules] seeded ${seed.id}: ${what} from ${seed.effectiveFrom}`);
  // A rebuild that is already running stores its figures after the wipe below: the
  // new number says they are old.
  await bumpAllWorkers(db);
  // Every pay_rule_versions write wipes the worker pay snapshots (see
  // routes/pay-rules.ts). The table is global, so every org's rows go.
  for (const table of ["worker_payslips_snapshot", "worker_history_snapshot"]) {
    try {
      await db.prepare(`DELETE FROM ${table}`).run();
    } catch (e) {
      console.warn(`[pay-rules] ${table} wipe after the seed failed:`, e);
    }
  }
}

export async function seedHoursOnlyRule(db: D1Database, versions?: PayRuleVersion[]): Promise<boolean> {
  const rules = hoursOnlySeedRules(versions ?? (await readVersionsFresh(db)));
  if (rules) await writeOwnerSeed(db, HOURS_ONLY_SEED, rules, "hours-only");
  return rules !== null;
}

// Owner ruling 2026-12-12: every hour worked on a Sunday is OT at 1.5x (was 2x);
// Sunday is not a rest day. From 2026-12-11; earlier dates keep 2x. Public
// holiday 3x and every other knob unchanged. Written once like the hours-only
// rule above; a later change is a newer scheduled rule, never an edit here.
export const SUNDAY_OT_SEED = {
  id: "prv-owner-20261212-sunday-ot-1-5",
  effectiveFrom: "2026-12-11",
  sundayOtMultiplier: 1.5,
  note: "Owner ruling 2026-12-12: Sunday hours are OT at 1.5x (was 2x); Sunday is not a rest day. Public holiday 3x unchanged. Added automatically on deploy.",
  createdBy: "system",
} as const;

/** The rules in force on 2026-12-11 with only the Sunday multiplier set to 1.5;
 *  null when 1.5 is already the rule on that date. */
export function sundayOtSeedRules(versions: PayRuleVersion[]): PayRulesConfig | null {
  const inForce = resolvePayRulesAsOf(versions, SUNDAY_OT_SEED.effectiveFrom);
  if (inForce.sundayOtMultiplier === SUNDAY_OT_SEED.sundayOtMultiplier) return null;
  return { ...inForce, sundayOtMultiplier: SUNDAY_OT_SEED.sundayOtMultiplier };
}

export async function seedSundayOtRule(db: D1Database, versions?: PayRuleVersion[]): Promise<boolean> {
  const rules = sundayOtSeedRules(versions ?? (await readVersionsFresh(db)));
  if (rules) await writeOwnerSeed(db, SUNDAY_OT_SEED, rules, "Sunday OT 1.5x");
  return rules !== null;
}

// Owner ruling 2026-12-25: every hour worked on a public holiday is OT at 1.5x,
// the same as a Sunday (was 3x). From 2026-12-25; earlier holidays keep 3x.
// Every other knob unchanged. Written once like the rules above; a later change
// is a newer scheduled rule, never an edit here.
export const HOLIDAY_OT_SEED = {
  id: "prv-owner-20261225-holiday-ot-1-5",
  effectiveFrom: "2026-12-25",
  holidayOtMultiplier: 1.5,
  note: "Owner ruling 2026-12-25: public holiday hours are OT at 1.5x, same as Sunday (was 3x). Added automatically on deploy.",
  createdBy: "system",
} as const;

/** The rules in force on 2026-12-25 with only the public-holiday multiplier set
 *  to 1.5; null when 1.5 is already the rule on that date. */
export function holidayOtSeedRules(versions: PayRuleVersion[]): PayRulesConfig | null {
  const inForce = resolvePayRulesAsOf(versions, HOLIDAY_OT_SEED.effectiveFrom);
  if (inForce.holidayOtMultiplier === HOLIDAY_OT_SEED.holidayOtMultiplier) return null;
  return { ...inForce, holidayOtMultiplier: HOLIDAY_OT_SEED.holidayOtMultiplier };
}

export async function seedHolidayOtRule(db: D1Database, versions?: PayRuleVersion[]): Promise<boolean> {
  const rules = holidayOtSeedRules(versions ?? (await readVersionsFresh(db)));
  if (rules) await writeOwnerSeed(db, HOLIDAY_OT_SEED, rules, "public holiday OT 1.5x");
  return rules !== null;
}

/** All versions, defaults-normalised, unsorted. A database without the table → empty
 *  list → every consumer falls back to DEFAULT_PAY_RULES. A database that gives no
 *  answer throws: the built-in rules are not the owner's (Sunday and holiday OT, the
 *  hour rate, the grace), so pay worked out with them is wrong. */
export async function loadPayRuleVersions(
  db: D1Database,
): Promise<PayRuleVersion[]> {
  try {
    await ensurePayRuleVersions(db);
    const res = await db
      .prepare("SELECT * FROM pay_rule_versions")
      .all<Row>();
    return (res.results ?? []).map(toVersion);
  } catch (e) {
    if (isNoAnswer(e)) throw e;
    console.warn("[pay-rules] load skipped (defaults apply):", e);
    return [];
  }
}
