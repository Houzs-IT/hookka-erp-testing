// The "Scan many" list and the stickers that are not in it yet: just read, or read
// without a line. Kept on the phone per worker from the moment they are read, so
// closing the app or losing the line loses nothing.
import type { BatchItem } from "./scan-batch";
import { sendBatch, type Post } from "./scan-send";

/** A sticker not in the list yet. `note` = the server answered, but a person is
 *  needed. `dept` = only a department QR was missing. */
export type Waiting = { raw: string; note?: string; dept?: true };
type Saved = { lines: BatchItem[]; waiting: Waiting[] };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const keyFor = (workerId: string) => `hookka.scanList.${workerId}`;

function load(store: Store, workerId: string): Saved {
  try {
    const s = JSON.parse(store.getItem(keyFor(workerId)) ?? "null") as Saved | null;
    if (s && Array.isArray(s.lines) && Array.isArray(s.waiting)) return s;
  } catch {
    /* unreadable = nothing saved */
  }
  return { lines: [], waiting: [] };
}

export function createScanList(store: Store, workerId: string, changed: () => void = () => {}) {
  let { lines, waiting } = load(store, workerId);
  let sending = false;

  const set = (next: Partial<Saved>) => {
    lines = next.lines ?? lines;
    waiting = next.waiting ?? waiting;
    try {
      const open = lines.filter((x) => !x.answer?.ok);
      if (!workerId) return;
      if (open.length === 0 && waiting.length === 0) store.removeItem(keyFor(workerId));
      else store.setItem(keyFor(workerId), JSON.stringify({ lines: open, waiting }));
    } catch {
      /* storage full or blocked: the list still works while the page is open */
    } finally {
      changed();
    }
  };

  /** Send the lines the worker has completed. Null = a send is already running and takes them. */
  async function flush(post: Post): Promise<{ error: string; notSent: boolean } | null> {
    if (sending) return null;
    sending = true;
    changed();
    const tried = new Set<string>();
    let result = { error: "", notSent: false };
    try {
      for (;;) {
        const now = lines.filter((x) => x.queued && !tried.has(x.key));
        if (now.length === 0) break;
        for (const x of now) tried.add(x.key);
        const out = await sendBatch(now, post);
        // Into the list as it is NOW: lines added while the request ran stay.
        const answers = new Map(out.items.map((x) => [x.key, x.answer]));
        set({ lines: lines.map((x) => (answers.get(x.key) ? { ...x, answer: answers.get(x.key), queued: false } : x)) });
        result = { error: out.error, notSent: out.notSent };
        if (out.error || out.notSent) break;
      }
    } finally {
      sending = false;
      changed();
    }
    return result;
  }

  return {
    lines: () => lines,
    waiting: () => waiting,
    sending: () => sending,
    /** The row is in the list. A line the server refused does not count: the
     *  row's other sticker may be scanned again, and `add` puts it in its place. */
    has(key: string): boolean {
      const same = lines.find((x) => x.key === key);
      return !!same && (!same.answer || same.answer.ok);
    },
    add(item: BatchItem) {
      // A line saved before and finished again replaces itself.
      set({ lines: [...lines.filter((x) => x.key !== item.key), item] });
    },
    remove: (key: string) => set({ lines: lines.filter((x) => x.key !== key) }),
    dropSaved: () => set({ lines: lines.filter((x) => !x.answer?.ok) }),
    clear: () => set({ lines: [] }),
    keep(raw: string, note?: string, dept?: boolean) {
      const one: Waiting = { raw, note, ...(dept ? { dept } : {}) };
      set({ waiting: waiting.some((w) => w.raw === raw) ? waiting.map((w) => (w.raw === raw ? one : w)) : [...waiting, one] });
    },
    /** A department QR was scanned: the stickers that waited for one are looked up again. */
    askAgain() {
      if (waiting.some((w) => w.dept)) set({ waiting: waiting.map((w) => (w.dept ? { raw: w.raw } : w)) });
    },
    forget(raw: string) {
      if (waiting.some((w) => w.raw === raw)) set({ waiting: waiting.filter((w) => w.raw !== raw) });
    },
    /** The worker's Complete: every open line, its old refusal cleared. */
    complete(post: Post) {
      set({ lines: lines.map((x) => (x.answer?.ok ? x : { ...x, answer: undefined, queued: true })) });
      return flush(post);
    },
    /** Line back, or Scan opened: only what the worker already completed. */
    resend: (post: Post) => flush(post),
  };
}
