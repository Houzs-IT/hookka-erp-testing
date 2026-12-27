// What the scanner decides after each picture: which code counts and when, when
// to zoom, where to focus, when a light helps, when to say what helps. No camera
// in here, only places and times, so every rule has a test.

import { createHold, HOLD_MS, pickAimed, type Seen } from "./aim";
import { isCodeShape, type Found } from "./find-code";
import type { Look } from "./reader";

interface Size {
  width: number;
  height: number;
}
/** What the screen shows, in parts of the picture (0..1). */
export interface View {
  /** The code under the aim. */
  box: { x: number; y: number; width: number; height: number; angle: number; kind: "qr" | "bar" } | null;
  /** How much of the wait is over; 1 = it was read. */
  rest: number;
}
export interface Todo {
  /** This code counts now. */
  read: Seen | null;
  view: View;
  /** Nothing can be read for a while: say what helps. */
  stuck: boolean;
  /** Something of this share of the width cannot be read: come nearer, or back. */
  zoomFor?: number;
  /** Nothing there any more: slowly back to the start. */
  home?: boolean;
  focus?: { x: number; y: number };
  nudge?: boolean;
  torch?: boolean;
  /** The place that was tapped held nothing. */
  missed?: boolean;
}

/** Scanning one after the other, a QR counts after this short rest: not the ones passed on the way. */
const PASS_MS = 180;
/** A code counts once, until it was out of the picture for this long. */
const AWAY_MS = 1200;
/** A slow phone takes no picture for a while: only this much of the gap counts as "away". */
const GAP_MS = 300;
/** Found but not readable, it still counts as "in the picture" for this long. */
const UNREAD_MS = 3000;
const TAP_MS = 1300;
const DARK = 45;

interface Thing {
  x: number;
  y: number;
  size: number;
  kind: "qr" | "bar";
}
const thingOf = (c: Seen | Found, { width, height }: Size): Thing => ({
  x: c.x / width,
  y: c.y / height,
  size: Math.max(c.width, c.height) / width,
  kind: c.kind,
});
/** The same thing at about the same place. */
const isSame = (a: Thing, b: Thing): boolean =>
  a.kind === b.kind && Math.hypot(a.x - b.x, a.y - b.y) < Math.max(0.12, a.size * 0.5) && a.size / b.size > 0.6 && a.size / b.size < 1.7;

export function createMind(startedAt: number) {
  const hold = createHold();
  /** The codes that counted and are still in the picture: when each was seen last. */
  const counted = new Map<string, number>();
  /** The one of them read last. */
  let last: { text: string; thing: Thing; readAt: number } | null = null;
  let tap: { x: number; y: number; until: number } | null = null;
  /** What the phone rests on now, read or not. */
  let resting: { thing: Thing; since: number; pictures: number } | null = null;
  let lookedAt = startedAt;
  let unreadSince = 0;
  let thereAt = startedAt;
  let readAt = startedAt;
  let zoomedAt = -Infinity;
  let focused = { x: 0.5, y: 0.5, at: startedAt };
  let nudgedAt = -Infinity;
  let isHome = true;
  let torch: "wait" | "on" | "done" = "wait";
  let torchAt = 0;
  let darkSince = 0;

  function restOn(thing: Thing | null, now: number) {
    if (!thing) resting = null;
    else if (resting && isSame(thing, resting.thing)) resting = { thing, since: resting.since, pictures: resting.pictures + 1 };
    else resting = { thing, since: now, pictures: 1 };
  }

  function light(level: number | undefined, now: number): boolean | undefined {
    if (torch === "on" && now - torchAt > 6000 && readAt < torchAt) {
      torch = "done"; // it did not help, and on film it blinds
      return false;
    }
    if (torch !== "wait" || level === undefined) return undefined;
    if (level >= DARK) darkSince = 0;
    else if (!darkSince) darkSince = now;
    else if (now - darkSince > 2000 && now - readAt > 2500) {
      torch = "on";
      torchAt = now;
      return true;
    }
    return undefined;
  }

  return {
    /** Where the phone points, in pixels: the middle, or the place just tapped. */
    aim({ width, height }: Size, now: number): { x: number; y: number } {
      const at = tap && now < tap.until ? tap : { x: 0.5, y: 0.5 };
      return { x: at.x * width, y: at.y * height };
    },
    /** The worker tapped the picture here (0..1): read this one, at once. */
    tap(x: number, y: number, now: number) {
      tap = { x, y, until: now + TAP_MS };
      hold.clear();
    },
    /** How long nothing was read although something is there. */
    hungry: (now: number): number => (unreadSince ? now - unreadSince : 0),
    /** The worker chose the light: it stays that way. */
    torchByHand() {
      torch = "done";
    },
    see(look: Look, size: Size, now: number, many: boolean): Todo {
      const todo: Todo = { read: null, view: { box: null, rest: 0 }, stuck: false };
      const tapped = !!tap && now < tap.until;
      if (tap && !tapped) {
        tap = null;
        todo.missed = true;
      }
      const picked = pickAimed(look.codes, this.aim(size, now));
      const something = picked?.code ?? look.found;
      const thing = something ? thingOf(something, size) : null;
      if (thing || look.found === null) restOn(thing, now);
      if (thing) {
        thereAt = now;
        isHome = false;
      }
      // Also beside the aim: two stickers next to each other stay two.
      const blind = Math.max(0, now - lookedAt - GAP_MS);
      lookedAt = now;
      const inPicture = new Set(look.codes.map((c) => c.text));
      for (const [text, at] of counted) {
        if (inPicture.has(text)) counted.set(text, now);
        else if (now - at - blind > AWAY_MS) counted.delete(text);
        else counted.set(text, at + blind);
      }
      if (last && !counted.has(last.text)) last = null;
      todo.torch = light(look.light, now);

      if (picked && thing) {
        const { code, sure } = picked;
        unreadSince = 0;
        todo.view.box = { x: thing.x, y: thing.y, width: code.width / size.width, height: code.height / size.height, angle: code.angle, kind: code.kind };
        if (counted.has(code.text) && !tapped) {
          last = { text: code.text, thing, readAt: now };
          todo.view.rest = 1;
          return todo;
        }
        const wait = tapped ? 0 : sure ? (many ? PASS_MS : 0) : HOLD_MS;
        const still = code.kind === "qr" && resting ? now - resting.since : 0;
        todo.view.rest = hold.see(code.text, now, { wait, qr: code.kind === "qr", still });
        if (todo.view.rest >= 1) {
          todo.read = code;
          counted.set(code.text, now);
          last = { text: code.text, thing, readAt: now };
          readAt = now;
          tap = null;
          hold.clear();
        }
        return todo;
      }

      todo.view.rest = hold.see("", now);
      if (!thing) {
        if (now - thereAt > 500) unreadSince = 0;
        if (now - thereAt > 3000 && !isHome) {
          isHome = true;
          todo.home = true;
        }
      } else if (last && isSame(thing, last.thing) && now - last.readAt < UNREAD_MS) {
        counted.set(last.text, now); // the one just read, not readable for a moment
      } else {
        if (!unreadSince) unreadSince = now;
        const unread = now - unreadSince;
        const steady = resting !== null && resting.pictures >= 3;
        if (steady && unread > 700 && now - zoomedAt > 2500 && look.found && isCodeShape(look.found)) {
          zoomedAt = now;
          todo.zoomFor = look.found.cut ? Math.max(thing.size, 0.9) : thing.size;
        }
        if (unread > 500 && (Math.hypot(thing.x - focused.x, thing.y - focused.y) > 0.15 || now - focused.at > 4000)) {
          focused = { x: thing.x, y: thing.y, at: now };
          todo.focus = { x: thing.x, y: thing.y };
        }
        if (unread > 2000 && now - nudgedAt > 2000) {
          nudgedAt = now;
          todo.nudge = true;
        }
      }
      todo.stuck = (unreadSince > 0 && now - unreadSince > 4000) || (!many && now - readAt > 7000);
      return todo;
    },
  };
}
export type Mind = ReturnType<typeof createMind>;
