// ---------------------------------------------------------------------------
// egress.ts: how many bytes each request reads from Supabase, per table.
//
// Supabase bills what leaves the database, and neither its logs nor
// pg_stat_statements carry a byte size. Same idea as @houzs-it/egress-tracking
// (Houzs ERP, Houzs Connect), but that package measures a result with
// JSON.stringify, i.e. a second full copy of it in memory. The department
// sheets already run into the Worker memory limit, so this one only adds up
// cell lengths, and samples long results instead of walking them.
//
// The figure is an estimate of what the app received. A read answered by
// Hyperdrive's own cache is counted too, although Supabase did not send it.
// ---------------------------------------------------------------------------
import type { Sql, TransactionSql } from "postgres";

/** A table below this in one request is left to the request's total. */
export const EGRESS_TABLE_MIN_BYTES = 64 * 1024;
const TABLES_PER_REQUEST = 10;
const LATE_POINTS_MAX = 40;
const SAMPLE = 200;

function listBytes(list: readonly unknown[], sample: number, size: (v: unknown) => number): number {
  const n = Math.min(list.length, sample);
  let sum = 0;
  // Uneven steps: lists repeat (every order's cards in department order), and
  // a fixed step would keep landing on the same department.
  for (let i = 0; i < n; i++) {
    const at = list.length === n ? i : ((i + ((i * 0.618034) % 1)) * list.length) / n;
    sum += size(list[Math.floor(at)]);
  }
  return n === 0 ? 0 : (sum / n) * list.length;
}

function valueBytes(v: unknown, sample: number): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "string") return v.length;
  if (typeof v === "boolean") return 1;
  if (typeof v !== "object") return String(v).length;
  if (v instanceof Date) return 24;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  // A JSON column, already parsed by the driver.
  const inner = Math.max(5, Math.floor(sample / 4));
  if (Array.isArray(v)) return 2 + v.length + listBytes(v, sample, (x) => valueBytes(x, inner));
  let sum = 2;
  for (const [k, x] of Object.entries(v)) sum += k.length + 4 + valueBytes(x, inner);
  return sum;
}

/** Bytes of a result as Postgres sends it: 7 per row and 4 per cell on top of the text. */
export function resultBytes(rows: unknown): number {
  if (!Array.isArray(rows)) return 0;
  return Math.round(
    listBytes(rows, SAMPLE, (row) => {
      let sum = 7;
      for (const v of Object.values((row ?? {}) as Record<string, unknown>)) sum += 4 + valueBytes(v, SAMPLE);
      return sum;
    }),
  );
}

/** The first table a statement touches. */
export function sqlTable(sql: string): string {
  const m = /\b(?:from|into|update|join)\s+"?(?:\w+"?\."?)?(\w+)/i.exec(sql);
  return m ? m[1].toLowerCase() : "-";
}

export type EgressPoint = { table: string; bytes: number; rows: number; queries: number; late: boolean };

/** Adds up one request's reads. After finish(), background work reports each large read by itself. */
export class EgressMeter {
  private tables = new Map<string, { bytes: number; rows: number; queries: number }>();
  private total = 0;
  private finished = false;
  private latePoints = 0;
  private emit: (p: EgressPoint) => void;

  constructor(emit: (p: EgressPoint) => void) {
    this.emit = emit;
  }

  /** Never throws: counting must not fail a query that worked. */
  add(sql: string, rows: unknown): void {
    try {
      const bytes = resultBytes(rows);
      const count = Array.isArray(rows) ? rows.length : 0;
      if (this.finished) {
        if (bytes < EGRESS_TABLE_MIN_BYTES || this.latePoints >= LATE_POINTS_MAX) return;
        this.latePoints++;
        this.emit({ table: sqlTable(sql), bytes, rows: count, queries: 1, late: true });
        return;
      }
      this.total += bytes;
      const table = sqlTable(sql);
      const t = this.tables.get(table) ?? { bytes: 0, rows: 0, queries: 0 };
      t.bytes += bytes;
      t.rows += count;
      t.queries += 1;
      this.tables.set(table, t);
    } catch {
      /* uncounted */
    }
  }

  /** Reports the request's largest tables and returns its total bytes. */
  finish(): number {
    if (this.finished) return this.total;
    this.finished = true;
    const large = [...this.tables].filter(([, t]) => t.bytes >= EGRESS_TABLE_MIN_BYTES);
    large.sort((a, b) => b[1].bytes - a[1].bytes);
    try {
      for (const [table, t] of large.slice(0, TABLES_PER_REQUEST)) this.emit({ table, ...t, late: false });
    } catch {
      /* unreported */
    }
    this.tables.clear();
    return this.total;
  }
}

type Unsafe = { unsafe: Sql["unsafe"] };

function meteredUnsafe(target: Unsafe, meter: EgressMeter): Sql["unsafe"] {
  return (async (query: string, params?: never) => {
    const rows = await target.unsafe(query, params);
    meter.add(query, rows);
    return rows;
  }) as unknown as Sql["unsafe"];
}

function meteredTx(tx: TransactionSql, meter: EgressMeter): TransactionSql {
  return {
    unsafe: meteredUnsafe(tx, meter),
    savepoint: (fn: (s: TransactionSql) => Promise<unknown>) => tx.savepoint((s) => fn(meteredTx(s, meter))),
  } as unknown as TransactionSql;
}

/** The parts of a postgres.js client that SupabaseAdapter uses, with every result counted. */
export function meteredSql(sql: Sql, meter: EgressMeter | undefined): Sql {
  if (!meter) return sql;
  return {
    unsafe: meteredUnsafe(sql, meter),
    begin: (fn: (tx: TransactionSql) => Promise<unknown>) => sql.begin((tx) => fn(meteredTx(tx, meter))),
  } as unknown as Sql;
}
