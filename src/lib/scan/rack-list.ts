// The boxes scanned for one rack, until one tap puts them there. The worker's
// Scan page and the public rack page (/r/…) keep this same list, so both can go
// from rack to rack without opening anything again (owner 2026-12-27).
//
// A code is taken at once and looked up behind it: the next box can be scanned
// while the last one is still being asked for.

import { parseItemQr, parseStickerData } from "../qr-utils";
import { RACK_STOCK_IN_MAX } from "../rack-stock-in-limit";
import { signal, type Taken } from "./feedback";

export interface Rack {
  id: string;
  /** "" = not known yet. */
  name: string;
}

/** What the server says about a scanned box (routes/public-rack-qr.ts). */
export interface Found {
  productionOrderId: string | null;
  jobCardId: string | null;
  pieceNo: number | null;
  totalPieces: number | null;
  /** The piece as its sticker names it. */
  description: string;
  salesOrderNo: string | null;
  poNo: string | null;
  currentRackId: string | null;
  currentRackLabel: string | null;
}

export interface Box {
  /** One sticker is one box. A loose item has the same code on every piece: each scan counts. */
  key: string;
  raw: string;
  /** "" = not looked up yet. */
  name: string;
  orderNo: string;
  /** The rack it stands on now. It moves. */
  from: string;
  productionOrderId: string | null;
  jobCardId: string | null;
  pieceNo: number | null;
  totalPieces: number | null;
  productCode?: string;
}

/** What happened last. Each page puts it in its own words. */
export type RackEvent =
  | { what: "added" | "already" | "here"; name: string; orderNo: string; from: string }
  | { what: "saved"; n: number; rack: string }
  | { what: "failed"; error?: string }
  /** These boxes are no longer in the system: out of the list, the others stay. */
  | { what: "boxGone"; names: string[] }
  | { what: "unknown" | "noRack" | "full" | "noLine" };

export interface RackState {
  rack: Rack | null;
  /** Another rack was scanned while boxes are still waiting for `rack`. */
  next: Rack | null;
  boxes: Box[];
  saving: boolean;
  last: RackEvent | null;
}

export interface Post {
  ok: boolean;
  error?: string;
  /** Nothing was saved, because of these boxes (their places in the list that was sent). */
  gone?: number[];
}

interface Options {
  /** Puts the boxes on the rack. Throws when there is no line. */
  post: (rackId: string, boxes: Box[]) => Promise<Post>;
  /** Where the list survives a closed page. */
  store?: { read: () => string | null; write: (text: string | null) => void };
  ask?: (rackId: string, raw: string) => Promise<Found | null>;
}

const NOTHING: RackState = { rack: null, next: null, boxes: [], saving: false, last: null };
/** A list from yesterday is of no use to anybody. */
const KEEP_MS = 12 * 60 * 60_000;
/** Look-ups at the same time, when many have to be asked again. */
const TOGETHER = 4;

class RackGone extends Error {}

async function askServer(rackId: string, raw: string): Promise<Found | null> {
  const res = await fetch(`/api/public/rack-qr/${encodeURIComponent(rackId)}/item?code=${encodeURIComponent(raw)}`, { cache: "no-store" });
  if (res.status === 404) throw new RackGone();
  if (!res.ok) throw new Error(`rack item ${res.status}`);
  const got = (await res.json()) as Found & { found?: boolean; productName?: string };
  return got.found ? { ...got, description: got.description || got.productName || got.poNo || "Item" } : null;
}

/** Belongs on a rack: a box with its Packing sticker, or a loose item. */
export function isForRack(raw: string): boolean {
  return /\/p\/[0-9a-f]{64}(?:[/?#]|$)/i.test(raw) || !!parseItemQr(raw) || parseStickerData(raw)?.deptCode === "PACKING";
}

/** The same box by another sticker (printed again). */
const boxId = ({ jobCardId, productionOrderId, pieceNo }: Pick<Found, "jobCardId" | "productionOrderId" | "pieceNo">, name: string): string =>
  jobCardId ? `${jobCardId}|${pieceNo ?? ""}` : productionOrderId ? `${productionOrderId}|${name}|${pieceNo ?? ""}` : "";

function load(store: Options["store"]): Partial<RackState> {
  try {
    const kept = JSON.parse(store?.read() ?? "null") as { at: number; rack: Rack; boxes: Box[] } | null;
    if (kept?.rack && Array.isArray(kept.boxes) && kept.boxes.length > 0 && Date.now() - kept.at < KEEP_MS) {
      return { rack: kept.rack, boxes: kept.boxes };
    }
  } catch {
    /* unreadable = nothing kept */
  }
  return {};
}

export function createRackList({ post, store, ask = askServer }: Options) {
  let state: RackState = { ...NOTHING, ...load(store) };
  /** Back to this one when the rack just scanned is not in the system. */
  let before: Rack | null = null;
  /** The boxes that were scanned for `before` and came along to the rack of now. */
  let cameAlong = new Set<string>();
  const watchers = new Set<() => void>();
  const asking = new Map<string, Promise<void>>();

  const tell = () => {
    for (const told of watchers) told();
  };
  const set = (change: Partial<RackState>) => {
    state = { ...state, ...change };
    try {
      store?.write(state.rack && state.boxes.length > 0 ? JSON.stringify({ at: Date.now(), rack: state.rack, boxes: state.boxes }) : null);
    } catch {
      /* storage full or blocked: the list still works while the page is open */
    }
    tell();
  };
  const without = (key: string) => state.boxes.filter((b) => b.key !== key);
  /** The code cannot stay in the list: out, with a sound that says so. */
  const refuse = (key: string, last: RackEvent, sound: "again" | "no") => {
    set({ boxes: without(key), last });
    signal(sound);
  };

  function lookUp(box: Box): Promise<void> {
    const running = asking.get(box.key);
    if (running) return running;
    const job = answer(box).finally(() => asking.delete(box.key));
    asking.set(box.key, job);
    return job;
  }

  async function answer({ key, raw }: Box): Promise<void> {
    const rack = state.rack;
    if (!rack) return;
    let got: Found | null;
    try {
      got = await ask(rack.id, raw);
    } catch (error) {
      if (error instanceof RackGone) return gone(rack.id);
      set({ last: { what: "noLine" } });
      return signal("no"); // it stays, and is asked again before it is saved
    }
    if (!state.boxes.some((b) => b.key === key)) return; // taken off the list meanwhile
    if (!got) return refuse(key, { what: "unknown" }, "no");
    const { productionOrderId, jobCardId, pieceNo, totalPieces } = got;
    const about = { name: got.description, orderNo: got.salesOrderNo || got.poNo || "", from: got.currentRackLabel ?? "" };
    if (state.rack && got.currentRackId === state.rack.id) return refuse(key, { what: "here", ...about }, "again");
    const id = boxId(got, about.name);
    if (id && state.boxes.some((b) => b.key !== key && b.name && boxId(b, b.name) === id)) return refuse(key, { what: "already", ...about }, "again");
    set({
      boxes: state.boxes.map((b) => (b.key === key ? { ...b, ...about, productionOrderId, jobCardId, pieceNo, totalPieces } : b)),
      last: { what: "added", ...about },
    });
  }

  function gone(id: string) {
    if (state.next?.id === id) set({ next: null, last: { what: "noRack" } });
    else if (state.rack?.id === id) {
      set({ ...NOTHING, rack: before, boxes: before ? state.boxes.filter((b) => cameAlong.has(b.key)) : [], last: { what: "noRack" } });
    } else return;
    signal("no");
  }

  /** On to the rack that was scanned last, once nothing waits for this one any more. */
  function goOn(): boolean {
    const { next } = state;
    if (!next || state.saving || state.boxes.length > 0) return false;
    before = state.rack;
    cameAlong = new Set();
    set({ rack: next, next: null });
    return true;
  }

  async function save(): Promise<boolean> {
    const { rack } = state;
    if (!rack || state.saving) return false;
    set({ saving: true, last: null });
    try {
      // Still being asked for, or there was no internet then. Also what is scanned meanwhile.
      for (;;) {
        const open = state.boxes.filter((b) => !b.name).slice(0, TOGETHER);
        if (open.length === 0) break;
        await Promise.all(open.map(lookUp));
        if (state.rack?.id !== rack.id) return false; // left, or the rack is gone: said there
        if (open.some(({ key }) => state.boxes.some((b) => b.key === key && !b.name))) {
          set({ last: { what: "noLine" } }); // heard already; another box may have been the last word
          return false;
        }
      }
      const boxes = state.boxes;
      if (boxes.length === 0) return false; // the look-ups said why
      const done = await post(rack.id, boxes);
      if (!done.ok) {
        const lost = (done.gone ?? []).flatMap((i) => boxes[i] ?? []);
        if (lost.length > 0) {
          const out = new Set(lost.map((b) => b.key));
          set({
            boxes: state.boxes.filter((b) => !out.has(b.key)),
            last: { what: "boxGone", names: lost.map((b) => [b.name, b.orderNo].filter(Boolean).join(" · ")) },
          });
          signal("no");
          return false;
        }
        set({ last: { what: "failed", error: done.error } });
        signal("no");
        return false;
      }
      // What was scanned meanwhile stays for the next tap.
      const sent = new Set(boxes.map((b) => b.key));
      set({ boxes: state.boxes.filter((b) => !sent.has(b.key)), last: { what: "saved", n: boxes.length, rack: rack.name } });
      signal("saved");
      return true;
    } catch {
      set({ last: { what: "noLine" } });
      signal("no");
      return false;
    } finally {
      set({ saving: false });
      goOn(); // the next rack was scanned during the save
    }
  }

  return {
    state: () => state,
    /** Another tab of this phone changed the list: one phone, one list. */
    sync() {
      if (state.saving) return;
      state = { ...NOTHING, rack: state.rack, ...load(store) };
      tell();
    },
    watch(told: () => void) {
      watchers.add(told);
      return () => void watchers.delete(told);
    },
    /** A rack was scanned. With boxes waiting for another one the person decides first. */
    open(rack: Rack): Taken {
      const old = state.rack;
      if (old?.id === rack.id) set({ rack: { ...rack, name: rack.name || old.name }, next: null, last: null });
      else if (old && state.boxes.length > 0) {
        set({ next: rack, last: null });
        return "done";
      } else {
        before = old;
        cameAlong = new Set();
        set({ rack, next: null, last: null });
      }
      return "more";
    },
    /** The rack's name is known now. */
    name(id: string, name: string) {
      const named = (r: Rack | null) => (r?.id === id ? { ...r, name } : r);
      set({ rack: named(state.rack), next: named(state.next) });
    },
    gone,
    /** A box was scanned. */
    read(raw: string): Taken {
      if (!state.rack) return "no";
      const loose = parseItemQr(raw);
      const key = loose ? `${raw}#${Date.now()}` : raw;
      const same = state.boxes.find((b) => b.key === key);
      if (same) {
        set({ last: { what: "already", name: same.name, orderNo: same.orderNo, from: "" } });
        return "again";
      }
      if (state.boxes.length >= RACK_STOCK_IN_MAX) {
        set({ last: { what: "full" } });
        return "no";
      }
      const box: Box = {
        key, raw, name: loose?.name ?? "", orderNo: "", from: "",
        productionOrderId: null, jobCardId: null, pieceNo: null, totalPieces: null,
        ...(loose?.code ? { productCode: loose.code } : {}),
      };
      set({ boxes: [...state.boxes, box], last: loose ? { what: "added", name: loose.name, orderNo: "", from: "" } : null });
      if (!loose) void lookUp(box);
      return "more";
    },
    remove: (key: string) => set({ boxes: without(key), last: null }),
    save,
    /** The waiting boxes go on their own rack, then the next one opens. False = still on this one. */
    async saveThenNext(): Promise<boolean> {
      const { next } = state;
      if (!next) return false;
      if (state.boxes.length > 0) await save();
      return goOn() || state.rack?.id === next.id;
    },
    /** The waiting boxes belong on the rack that was scanned last. */
    moveToNext() {
      const { rack, next, boxes } = state;
      if (!next) return;
      before = rack;
      cameAlong = new Set(boxes.map((b) => b.key));
      // A box that stands there already needs no "will move here".
      set({ rack: next, next: null, last: null, boxes: boxes.map((b) => (b.from === next.name ? { ...b, from: "" } : b)) });
    },
    /** Not that rack: go on with this one. */
    stay: () => set({ next: null }),
    close() {
      before = null;
      cameAlong = new Set();
      set({ ...NOTHING });
    },
  };
}
export type RackList = ReturnType<typeof createRackList>;

/** What the server needs of each box. */
export const boxesToSend = (boxes: readonly Box[]) =>
  boxes.map((b) => ({
    productionOrderId: b.productionOrderId,
    jobCardId: b.jobCardId,
    pieceNo: b.pieceNo,
    totalPieces: b.totalPieces,
    description: b.name,
    ...(b.productCode ? { productCode: b.productCode } : {}),
    qty: 1,
  }));
