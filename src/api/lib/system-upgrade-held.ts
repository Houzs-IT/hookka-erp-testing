// What arrived while the system was under maintenance (docs/MAINTENANCE-SWITCH.md): mail, IT Hub news, customer
// survey replies and timed jobs. Kept encrypted in the key store, put back after the opening in the order it came,
// and removed only once the work itself says it finished. What does not finish goes to a list for a person.
import { upgradeKey, upgradeStore, type UpgradeEnv } from "./system-upgrade";

const KEY_BYTES = 32;
const LEASE_MS = 11 * 60_000;
const COUNTS_KEPT_MS = 30_000;
const TRIES = 3;
/** One value of the key store holds 25 MiB. A mail with its files is at most about 20 MB. */
export const MAX_HELD_BYTES = 24 * 1024 * 1024;

export type HeldKind = "mail" | "event" | "survey" | "job";
/** Kept beside the value, so that a list tells the order without opening anything. */
type Meta = { at: string; kind: HeldKind; job: string; k: number; iv: string; tries: number; why?: string };
export type HeldItem = { id: string; at: string; kind: HeldKind; path: string; body: Uint8Array<ArrayBuffer> };
/** `job` = the address of the timed job, "" for the rest: a survey address is itself a secret. */
export type FailedItem = { id: string; at: string; kind: HeldKind; job: string; why: string };
/** `retry` false: trying again cannot change the result, a person looks now. */
export type PutBackResult = { finished: true } | { finished: false; why: string; retry: boolean };

const enc = new TextEncoder();
const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** SYSTEM_UPGRADE_HOLD_KEYS = "1:<32 bytes, base64>", a newer one added behind it with a higher number. */
function holdKeys(env: UpgradeEnv): Map<number, Uint8Array<ArrayBuffer>> {
  const keys = new Map<number, Uint8Array<ArrayBuffer>>();
  for (const entry of (env.SYSTEM_UPGRADE_HOLD_KEYS ?? "").split(/[\s,]+/)) {
    const m = /^(\d{1,4}):([A-Za-z0-9+/=]+)$/.exec(entry);
    if (!m) continue;
    try {
      const bytes = fromBase64(m[2]);
      if (bytes.length === KEY_BYTES) keys.set(Number(m[1]), bytes);
    } catch {
      console.error(`[system-upgrade] hold key ${m[1]} is not readable`);
    }
  }
  return keys;
}

export const canKeep = (env: UpgradeEnv): boolean => holdKeys(env).size > 0;

const aesKey = (bytes: Uint8Array<ArrayBuffer>, use: "encrypt" | "decrypt"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [use]);

const box = (code: string, which: "held" | "failed"): string => upgradeKey(code, `${which}/`);
const sha256Hex = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Keeps one request. Resolves only once the key store has confirmed it. A job that already waits is not kept twice. */
export async function holdItem(env: UpgradeEnv, code: string, item: { kind: HeldKind; path: string; body: Uint8Array<ArrayBuffer> }): Promise<void> {
  if (item.body.length > MAX_HELD_BYTES) throw new Error("too large to keep");
  const keys = holdKeys(env);
  const newest = Math.max(...keys.keys());
  const bytes = keys.get(newest);
  if (!bytes) throw new Error("no hold key is set");
  const at = new Date().toISOString();
  const id = item.kind === "job" ? `job-${await sha256Hex(`${item.path} ${new TextDecoder().decode(item.body)}`)}` : `${at}-${crypto.randomUUID()}`;
  const kv = upgradeStore(env);
  if (item.kind === "job" && (await kv.getWithMetadata(box(code, "held") + id, "arrayBuffer")).metadata) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const address = enc.encode(`${item.path}\n`);
  const sealed = new Uint8Array(address.length + item.body.length);
  sealed.set(address);
  sealed.set(item.body, address.length);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, await aesKey(bytes, "encrypt"), sealed);
  const metadata: Meta = { at, kind: item.kind, job: item.kind === "job" ? item.path : "", k: newest, iv: toBase64(iv), tries: 0 };
  await kv.put(box(code, "held") + id, data, { metadata });
  counted.delete(code);
}

type Listed = { id: string; meta: Meta };
async function listBox(env: UpgradeEnv, code: string, which: "held" | "failed", most: number): Promise<Listed[]> {
  const prefix = box(code, which);
  const out: Listed[] = [];
  let cursor: string | undefined;
  do {
    const found: KVNamespaceListResult<Meta> = await upgradeStore(env).list<Meta>({ prefix, cursor });
    for (const k of found.keys) if (k.metadata) out.push({ id: k.name.slice(prefix.length), meta: k.metadata });
    cursor = found.list_complete ? undefined : found.cursor;
  } while (cursor && out.length < most);
  return out.sort((a, b) => a.meta.at.localeCompare(b.meta.at));
}

const counted = new Map<string, { at: number; held: number; failed: number }>();

/** How many wait and how many need a person. Counts only, remembered for 30 seconds. */
export async function heldCounts(env: UpgradeEnv, code: string): Promise<{ held: number; failed: number }> {
  const known = counted.get(code);
  if (known && Date.now() - known.at < COUNTS_KEPT_MS) return { held: known.held, failed: known.failed };
  const [held, failed] = await Promise.all([listBox(env, code, "held", 5000), listBox(env, code, "failed", 5000)]);
  counted.set(code, { at: Date.now(), held: held.length, failed: failed.length });
  return { held: held.length, failed: failed.length };
}

async function open(env: UpgradeEnv, code: string, { id, meta }: Listed): Promise<{ path: string; body: Uint8Array<ArrayBuffer> } | null> {
  const value = await upgradeStore(env).get(box(code, "held") + id, "arrayBuffer");
  if (!value) return null;
  const bytes = holdKeys(env).get(meta.k);
  if (!bytes) throw new Error(`hold key ${meta.k} is missing`);
  const text = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(meta.iv), additionalData: enc.encode(id) }, await aesKey(bytes, "decrypt"), value));
  const end = text.indexOf(10);
  return { path: new TextDecoder().decode(text.subarray(0, end)), body: text.slice(end + 1) };
}

async function move(env: UpgradeEnv, code: string, { id, meta }: Listed, to: "held" | "failed"): Promise<boolean> {
  const from = to === "held" ? "failed" : "held";
  const kv = upgradeStore(env);
  const value = await kv.get(box(code, from) + id, "arrayBuffer");
  if (!value) return false;
  await kv.put(box(code, to) + id, value, { metadata: meta });
  await kv.delete(box(code, from) + id);
  counted.delete(code);
  return true;
}

const leaseKey = (code: string): string => upgradeKey(code, "putting-back");

export type PutBackLimits = {
  /** Jobs can take minutes; only a call that somebody waits for may run them. */
  jobs: boolean;
  /** Nothing new is started after this long. */
  startForMs: number;
};

/**
 * Puts back what waits, one at a time: first what came from outside, oldest first, then the jobs, earliest first. The
 * key store has no lock, so the lease only makes a double run unlikely; everything put back is safe to do twice.
 */
export async function putBackHeld(
  env: UpgradeEnv,
  code: string,
  limits: PutBackLimits,
  stillOpen: () => Promise<boolean>,
  apply: (item: HeldItem) => Promise<PutBackResult>,
): Promise<{ finished: number; waiting: number; failed: number }> {
  const done = { finished: 0, waiting: 0, failed: 0 };
  const all = (await listBox(env, code, "held", 1000)).filter((x) => limits.jobs || x.meta.kind !== "job");
  if (all.length === 0 || !(await stillOpen())) return done;
  const kv = upgradeStore(env);
  if (Number(await kv.get(leaseKey(code))) > Date.now()) return done;
  const started = Date.now();
  let leasedAt = 0;
  try {
    for (const item of [...all.filter((x) => x.meta.kind !== "job"), ...all.filter((x) => x.meta.kind === "job")]) {
      if (Date.now() - started >= limits.startForMs || !(await stillOpen())) break;
      // The key store takes one write a second for one key.
      if (Date.now() - leasedAt > 30_000) {
        leasedAt = Date.now();
        await kv.put(leaseKey(code), String(leasedAt + LEASE_MS), { expirationTtl: LEASE_MS / 1000 });
      }
      const { id, meta } = item;
      let result: PutBackResult;
      try {
        const opened = await open(env, code, item);
        if (!opened) continue;
        result = await apply({ id, at: meta.at, kind: meta.kind, ...opened }).catch((e: unknown): PutBackResult => {
          console.error("[system-upgrade] a kept item was not put back:", why(e));
          return { finished: false, why: "It could not be saved.", retry: true };
        });
      } catch (e) {
        console.error("[system-upgrade] a kept item could not be opened:", why(e));
        result = { finished: false, why: "It could not be read.", retry: false };
      }
      const tries = meta.tries + 1;
      if (result.finished) {
        await kv.delete(box(code, "held") + id);
        done.finished += 1;
      } else if (result.retry && tries < TRIES) {
        const value = await kv.get(box(code, "held") + id, "arrayBuffer");
        if (value) await kv.put(box(code, "held") + id, value, { metadata: { ...meta, tries } });
        done.waiting += 1;
      } else {
        await move(env, code, { id, meta: { ...meta, tries: 0, why: result.why.slice(0, 200) } }, "failed");
        console.error(`[system-upgrade] a kept ${meta.kind} needs a person`);
        done.failed += 1;
      }
    }
  } finally {
    counted.delete(code);
    // Refused when the lease was written less than a second ago: it then runs out by itself.
    await kv.delete(leaseKey(code)).catch((e: unknown) => console.warn("[system-upgrade] the lease was not given back:", why(e)));
  }
  return done;
}

/** What needs a person, oldest first. */
export async function failedItems(env: UpgradeEnv, code: string): Promise<FailedItem[]> {
  const found = await listBox(env, code, "failed", 200);
  return found.map(({ id, meta }) => ({ id, at: meta.at, kind: meta.kind, job: meta.job, why: meta.why ?? "" }));
}

/** A person wants it tried once more (`again`), or settled it by hand. */
export async function settleFailed(env: UpgradeEnv, code: string, id: string, again: boolean): Promise<boolean> {
  const item = (await listBox(env, code, "failed", 5000)).find((x) => x.id === id);
  if (!item) return false;
  if (again) return move(env, code, item, "held");
  await upgradeStore(env).delete(box(code, "failed") + id);
  counted.delete(code);
  return true;
}

const MOST_LINES = 2_000;
let linesWritten = 0;
export type RefusedClockIn = { id: string; at: string; who: string; out: boolean };
const LINES = "clock-ins/";
const LINE_ID = /^[0-9T:.Z-]{24}-[0-9a-f-]{36}$/;

/** One line for HR: when, in or out, and the sign-in reference. Not a clock-in: no photo, no place. */
export async function noteRefusedClockIn(env: UpgradeEnv, code: string, who: string, out: boolean): Promise<void> {
  if (linesWritten >= MOST_LINES) return;
  linesWritten += 1;
  const at = new Date().toISOString();
  await upgradeStore(env).put(upgradeKey(code, `${LINES}${at}-${crypto.randomUUID()}`), "1", { metadata: { who, out } });
}

export async function refusedClockIns(env: UpgradeEnv, code: string): Promise<RefusedClockIn[]> {
  const prefix = upgradeKey(code, LINES);
  const found = await upgradeStore(env).list<{ who: string; out: boolean }>({ prefix });
  return found.keys.flatMap((k) => {
    const id = k.name.slice(prefix.length);
    return k.metadata && LINE_ID.test(id) ? [{ id, at: id.slice(0, 24), who: k.metadata.who, out: k.metadata.out }] : [];
  });
}

export async function clearRefusedClockIns(env: UpgradeEnv, code: string, ids: string[]): Promise<void> {
  const kv = upgradeStore(env);
  for (const id of ids) if (LINE_ID.test(id)) await kv.delete(upgradeKey(code, LINES + id));
}
