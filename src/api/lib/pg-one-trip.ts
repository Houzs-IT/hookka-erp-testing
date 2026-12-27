// ---------------------------------------------------------------------------
// One question to the database, one round trip.
//
// postgres.js without prepared statements sends a question with values in two
// trips: first the text, to hear which type each value has, then the values. The
// types belong to the text, so this server instance keeps them: from the second
// time on everything goes out at once, and questions started together
// (Promise.all, a batch) follow each other on the line without waiting.
//
// The messages stay the same ones, byte for byte (tests/pg/one-trip.test.mjs
// compares them). The text still names no types, so the database decides as
// before; only the wait in the middle is gone. The types are needed because the
// driver writes some values by them: 1 for a boolean column goes out as "f", a
// string for a jsonb column in quotes.
//
// A question that stands behind another one must not fail while the driver
// writes it: from then on every answer would reach the wrong question. So each
// value is written here first, and what cannot be written is never sent.
// ---------------------------------------------------------------------------
import type { Sql } from "postgres";

type Write = Record<number, ((value: unknown) => unknown) | undefined>;
/** What the driver keeps on a question (postgres.js 3.4, src/connection.js `build`). */
type Question = Promise<unknown> & { statement?: { types: number[] } | null; execute?: () => unknown };
type Unsafe = (text: string, values?: unknown[], options?: object) => Question;
type Scope = { unsafe: Unsafe; begin?: Transaction; savepoint?: Transaction };
type Transaction = (...args: [...string[], (scope: Scope) => unknown]) => Promise<unknown>;
export type Asked = [text: string, values: unknown[]];
export type OneTripSql = Sql & { readTogether(asked: Asked[]): Promise<unknown[]> };

const MOST_TEXTS = 4000;
/** A longer text is a list of ids that hardly comes twice. */
const LONGEST_TEXT = 20_000;
/** The driver's own limit. */
const MOST_VALUES = 65_534;

/** The type of every value, by the text and the types the driver names itself. */
const typesOf = new Map<string, number[]>();

/** What the driver tells the database from the value alone (`inferType`); 0 = the database says it. */
function ownType(value: unknown): number {
  if (typeof value === "boolean") return 16;
  if (typeof value === "bigint") return 20;
  if (value instanceof Date) return 1184;
  if (value instanceof Uint8Array) return 17;
  return Array.isArray(value) ? ownType(value[0]) : 0;
}

const keyOf = (text: string, values: unknown[]) => `${values.map(ownType).join("").replace(/^0+$/, "")}|${text}`;

/** False for a text this server instance has not asked yet: its answer teaches the types. */
export const typesKnown = (text: string, values: unknown[]) => values.length === 0 || typesOf.has(keyOf(text, values));

const failure = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code });

function written(value: unknown, type: number, write: Write): string {
  const text = write[type] ? write[type](value) : `${value}`;
  if (typeof text !== "string") throw new TypeError("a value for the database could not be written");
  return text;
}

function ask(unsafe: Unsafe, write: Write, text: string, values: unknown[]): Question {
  const key = keyOf(text, values);
  const types = typesOf.get(key);
  let ready: unknown[];
  try {
    if (values.length >= MOST_VALUES) throw failure("MAX_PARAMETERS_EXCEEDED", "Max number of parameters (65534) exceeded");
    ready = values.map((value, i) => {
      if (value === undefined) throw failure("UNDEFINED_VALUE", "Undefined values are not allowed");
      const own = ownType(value);
      if (value === null || !(own || types)) return value;
      const out = written(value, own || types![i], write);
      return own ? value : out;
    });
  } catch (err) {
    return Promise.reject(err);
  }
  const question = unsafe(text, ready);
  if (types) Object.defineProperty(question, "describeFirst", { get: () => false, set() {} });
  // Every answer names the types again, so a column that got another type is noticed.
  const learn = () => {
    const now = question.statement?.types;
    if (!now || now.length !== values.length || !now.every(Boolean) || text.length > LONGEST_TEXT) return;
    if (typesOf.size >= MOST_TEXTS && !types) typesOf.clear();
    typesOf.set(key, now);
  };
  question.then(learn, learn);
  return question;
}

/**
 * The same client, asking in one trip; so do the handles its transactions and
 * savepoints hand out. A question starts when it is made, so questions made one
 * after the other also reach the database in that order.
 */
export function oneTrip(client: Sql): OneTripSql {
  const write = client.options.serializers as Write;
  const teach = (scope: Scope): Scope => {
    const { unsafe, begin, savepoint } = scope;
    const inside = (run: Transaction): Transaction => (...args) => {
      const work = args.pop() as (scope: Scope) => unknown;
      return run(...(args as string[]), (inner: Scope) => work(teach(inner)));
    };
    scope.unsafe = (plain, values, options) => {
      // Test site only: its Hyperdrive keeps the answer of a plain SELECT for a
      // minute, the live one keeps nothing. A text naming a volatile function,
      // also in a comment, is not kept.
      const text = /^\s*(?:select|with)\b/i.test(plain) ? `${plain} /* now() */` : plain;
      const question = values?.length && !options ? ask(unsafe, write, text, values) : unsafe(text, values, options);
      question.execute?.();
      return question;
    };
    if (begin) scope.begin = inside(begin);
    if (savepoint) scope.savepoint = inside(savepoint);
    return scope;
  };
  const taught = teach(client as unknown as Scope);
  return Object.assign(taught as unknown as Sql, {
    /**
     * BEGIN, the reads and COMMIT in one trip. Only for statements that change
     * nothing: they are on their way before the answer to BEGIN is known, and
     * when that one failed they ran outside a transaction.
     */
    async readTogether(asked: Asked[]): Promise<unknown[]> {
      const sent = [taught.unsafe("begin"), ...asked.map(([text, values]) => taught.unsafe(text, values)), taught.unsafe("commit")];
      const answers = await Promise.allSettled(sent);
      for (const a of answers) if (a.status === "rejected") throw a.reason;
      return answers.slice(1, -1).map((a) => (a as PromiseFulfilledResult<unknown>).value);
    },
  });
}
