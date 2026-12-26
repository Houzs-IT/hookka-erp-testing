// Saved copies that do not fit in localStorage (the production sheets, 6-12 MB), kept in IndexedDB so
// that closing the app, or the reload after a release, does not lose them. Best effort: any failure
// here reads as "no copy" and the page loads from the server as before.
import { API_CACHE_PREFIX, onForgetApiCache } from "./local-store";

export type BigCopy = { text: string; version?: string; fetchedAt: number };
type Row = BigCopy & { url: string; owner: string };
type Size = { url: string; owner: string; size: number; at: number };

/** A copy older than this is not shown: it covers a long weekend. */
export const COPY_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;
// About six department sheets.
const MAX_TOTAL_CHARS = 45_000_000;
// A busy sheet changes every few seconds; writing 6-12 MB each time would keep the disk busy all day.
const SAVE_EVERY_MS = 2 * 60 * 1000;
// After an edit dropped a copy, the list is saved again once nobody edited it for this long.
const SAVE_AFTER_EDIT_MS = 30 * 1000;

// Whose copies these are. Sign-out and sign-in remove this key at once (forgetApiCache), and a row of
// another owner is never returned. So the next person cannot be shown them, even when the browser was
// closed before the rows themselves were deleted.
const OWNER_KEY = `${API_CACHE_PREFIX}owner`;
function owner(create = false): string | null {
  try {
    let id = localStorage.getItem(OWNER_KEY);
    if (!id && create) {
      id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(OWNER_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

/** False when there is certainly nothing to read, so a caller need not wait for the answer. */
export function mayHaveBigCopies(): boolean {
  return typeof indexedDB !== "undefined" && owner() !== null;
}

const ask = <T>(rq: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });

let opening: Promise<IDBDatabase | null> | null = null;
function openDb(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    const rq = indexedDB.open("hookka-big-copies", 1);
    rq.onupgradeneeded = () => {
      rq.result.createObjectStore("rows", { keyPath: "url" });
      rq.result.createObjectStore("sizes", { keyPath: "url" });
    };
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => resolve(null);
  });
  return opening;
}

/** Run `work`; a phone can drop the connection while the app is in the background, so open it anew next time. */
async function withDb<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T | null> {
  try {
    const db = await openDb();
    return db ? await work(db) : null;
  } catch {
    opening = null;
    return null;
  }
}

export function readBigCopy(url: string): Promise<BigCopy | null> {
  const mine = owner();
  if (!mine) return Promise.resolve(null);
  return withDb(async (db) => {
    const row = await ask<Row | undefined>(db.transaction("rows").objectStore("rows").get(url));
    if (!row || row.owner !== mine || Date.now() - row.fetchedAt > COPY_MAX_AGE_MS) return null;
    return owner() === mine ? row : null; // signed out while reading
  });
}

const lastSaved = new Map<string, number>();
/** Keep `copy`, at most once every two minutes per list. True when this call writes it. */
export function saveBigCopy(url: string, copy: BigCopy): boolean {
  if (typeof indexedDB === "undefined" || copy.text.length > MAX_TOTAL_CHARS) return false;
  const now = Date.now();
  if (now - (lastSaved.get(url) ?? -Infinity) < SAVE_EVERY_MS) return false;
  const mine = owner(true);
  if (!mine) return false;
  lastSaved.set(url, now);
  void withDb(async (db) => {
    const tx = db.transaction(["rows", "sizes"], "readwrite");
    const rows = tx.objectStore("rows");
    const sizes = tx.objectStore("sizes");
    rows.put({ url, owner: mine, ...copy } satisfies Row);
    sizes.put({ url, owner: mine, size: copy.text.length, at: copy.fetchedAt } satisfies Size);
    // Newest first; what is over the limit, too old or somebody else's goes.
    const all = (await ask<Size[]>(sizes.getAll())).sort((a, b) => b.at - a.at);
    let total = 0;
    for (const s of all) {
      total += s.size;
      if (total <= MAX_TOTAL_CHARS && s.owner === mine && now - s.at <= COPY_MAX_AGE_MS) continue;
      rows.delete(s.url);
      sizes.delete(s.url);
    }
  });
  return true;
}

function deleteRows(range: string | IDBKeyRange | null): void {
  if (!mayHaveBigCopies() && range !== null) return;
  void withDb(async (db) => {
    const tx = db.transaction(["rows", "sizes"], "readwrite");
    for (const name of ["rows", "sizes"]) {
      const store = tx.objectStore(name);
      if (range === null) store.clear();
      else store.delete(range);
    }
  });
}

function edited(match: (url: string) => boolean): void {
  const at = Date.now() - SAVE_EVERY_MS + SAVE_AFTER_EDIT_MS;
  for (const url of lastSaved.keys()) if (match(url)) lastSaved.set(url, at);
}
export function dropBigCopy(url: string): void {
  edited((u) => u === url);
  deleteRows(url);
}
export function dropBigCopies(prefix: string): void {
  edited((u) => u.startsWith(prefix));
  if (typeof IDBKeyRange !== "undefined") deleteRows(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
}
onForgetApiCache(() => {
  lastSaved.clear();
  deleteRows(null);
});
