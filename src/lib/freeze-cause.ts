// ---------------------------------------------------------------------------
// freeze-cause.ts — why a freeze of over 1 s happened, from the browser's
// long-animation-frame entry (Chromium only). Used by fe-rum.ts (the browser)
// and routes/fe-rum.ts (which checks the same shapes again, the route is public).
//
// What may leave the browser: the file name of one of OUR build files, the
// function name and position in it, and what kind of thing started it. Never
// the entry's `invoker` (it names page elements, ids and addresses), never
// anything typed, never a record id.
// ---------------------------------------------------------------------------

/** Only a longer freeze than this is explained. */
export const FREEZE_EXPLAIN_MS = 1000;

export const FREEZE_STARTS = [
  "click", "typing", "timer", "response", "screen-update", "promise", "frame", "event", "page-load", "callback", "unknown",
] as const;
export type FreezeStart = (typeof FREEZE_STARTS)[number];

export type ScriptTiming = {
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  duration?: number;
};
export type LongFrame = {
  startTime: number;
  duration: number;
  styleAndLayoutStart?: number;
  firstUIEventTimestamp?: number;
  scripts?: readonly ScriptTiming[];
};
export type FreezeCause = {
  value: number; // ms the page was frozen
  by: FreezeStart;
  file: string; // our build file, "" when none of our code ran long
  fn: string;
  at: number; // position in that file, -1 when not known
  script: number; // ms that function ran
  draw: number; // ms of the frame spent on style, layout and painting
};

/** A path with every part that is not a plain lower-case word replaced: /sales/SO-0001 -> /sales/:id. */
export function maskPath(path: string): string {
  return String(path)
    .split(/[?#]/)[0]
    .split("/")
    .map((part) => (part === "" || /^[a-z]+(-[a-z]+)*$/.test(part) ? part : ":id"))
    .join("/")
    .slice(0, 200);
}

export const OUR_FILE = /^[\w.-]{1,80}\.js$/;
export const FUNCTION_NAME = /^[A-Za-z_$][\w$.]{0,59}$/;

/** The file name when the script is one of this app's build files; "" otherwise. */
function ownFile(url: string | undefined, origin: string): string {
  if (!url?.startsWith(`${origin}/assets/`)) return "";
  const name = url.slice(origin.length + "/assets/".length).split(/[?#]/)[0];
  return OUR_FILE.test(name) ? name : "";
}

function startedBy(s: ScriptTiming): FreezeStart {
  const invoker = s.invoker ?? "";
  switch (s.invokerType) {
    case "event-listener": {
      const type = /\.on([a-z]+)$/.exec(invoker)?.[1] ?? "";
      if (/^(click|dblclick|pointerdown|pointerup|mousedown|mouseup|touchstart|touchend)$/.test(type)) return "click";
      if (/^(keydown|keyup|keypress|input|change)$/.test(type)) return "typing";
      // React does its screen updates from a message to itself.
      if (type === "message") return "screen-update";
      if (/^(load|loadend|readystatechange)$/.test(type) && invoker.startsWith("XMLHttpRequest")) return "response";
      return "event";
    }
    case "user-callback":
      if (/set(Timeout|Interval)/.test(invoker)) return "timer";
      return /FrameRequest|requestAnimationFrame/i.test(invoker) ? "frame" : "callback";
    case "resolve-promise":
    case "reject-promise":
      return /fetch|Response\./.test(invoker) ? "response" : "promise";
    case "classic-script":
    case "module-script":
      return "page-load";
    default:
      return "unknown";
  }
}

/**
 * Null for a frame of 1 s or less. `waited` is time inside the frame that a
 * message box held the page, which is nobody's freeze.
 */
export function freezeCause(frame: LongFrame, origin: string, waited: number): FreezeCause | null {
  const value = Math.round(frame.duration - waited);
  if (!(value > FREEZE_EXPLAIN_MS)) return null;
  const longest = (list: readonly ScriptTiming[]) =>
    list.reduce<ScriptTiming | undefined>((best, s) => ((s.duration ?? 0) > (best?.duration ?? -1) ? s : best), undefined);
  const scripts = frame.scripts ?? [];
  const ours = longest(scripts.filter((s) => ownFile(s.sourceURL, origin) !== ""));
  const s = ours ?? longest(scripts);
  const fn = ours?.sourceFunctionName ?? "";
  const end = frame.startTime + frame.duration;
  return {
    value,
    by: s ? startedBy(s) : frame.firstUIEventTimestamp ? "event" : "unknown",
    file: ours ? ownFile(ours.sourceURL, origin) : "",
    fn: FUNCTION_NAME.test(fn) ? fn : "",
    at: ours?.sourceCharPosition ?? -1,
    script: Math.round(ours?.duration ?? 0),
    draw: frame.styleAndLayoutStart ? Math.max(0, Math.round(end - frame.styleAndLayoutStart)) : 0,
  };
}
