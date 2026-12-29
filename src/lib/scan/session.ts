// One open camera: takes picture after picture, lets it be read (camera-reader),
// asks what to do (mind) and does it: tell the page, move the lens, turn the light.

import { createCameraReader } from "./camera-reader";
import type { Lens } from "./lens";
import { createMind, type View } from "./mind";

export interface SessionEvents {
  /** One code after the other: a code passed on the way does not count. */
  many: () => boolean;
  /** True = go on with the next code. */
  onRead: (text: string, kind: "qr" | "bar") => boolean;
  onView: (view: View) => void;
  onStuck: (stuck: boolean) => void;
  onTorch: (on: boolean) => void;
  /** Nothing was read at the place that was tapped. */
  onMissed: () => void;
  onFirstPicture: () => void;
  /** The phone took the camera away (a call, another app). */
  onLost: () => void;
}

/** No new picture for this long: the camera is gone. */
const DEAD_MS = 3000;

export function startSession(video: HTMLVideoElement, lens: Lens, on: SessionEvents) {
  const mind = createMind(performance.now());
  const reader = createCameraReader(video);
  let closed = false;
  let busy = false;
  let started = false;
  let stuck = false;
  let pictureAt = performance.now();
  let shownAt = -1;
  let timer = 0;
  let frame = 0;

  function act(todo: ReturnType<typeof mind.see>) {
    on.onView(todo.view);
    if (todo.stuck !== stuck) {
      stuck = todo.stuck;
      on.onStuck(stuck);
    }
    if (todo.missed) on.onMissed();
    if (todo.zoomFor) lens.aimFor(todo.zoomFor);
    if (todo.home) lens.home();
    if (todo.focus) void lens.focusOn(todo.focus.x, todo.focus.y);
    if (todo.nudge) void lens.nudge();
    if (todo.torch !== undefined && lens.hasTorch) {
      const light = todo.torch;
      void lens.torch(light).then((done) => done && !closed && on.onTorch(light));
    }
    if (todo.read) {
      lens.stay();
      reader.forget();
      if (!on.onRead(todo.read.text, todo.read.kind)) close();
    }
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    if ("cancelVideoFrameCallback" in video) video.cancelVideoFrameCallback(frame);
    else cancelAnimationFrame(frame);
  }

  async function look() {
    if (closed || busy) return;
    busy = true;
    const from = performance.now();
    try {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        if (video.currentTime !== shownAt) {
          shownAt = video.currentTime;
          pictureAt = from;
        }
        if (!started) {
          started = true;
          on.onFirstPicture();
        }
        lens.step(from);
        const size = { width: video.videoWidth, height: video.videoHeight };
        const seen = await reader.look(mind.aim(size, from), mind.hungry(from));
        if (!closed) act(mind.see(seen, size, performance.now(), on.many()));
      }
    } catch (error) {
      console.warn("[scan] picture not read", error); // the next one is
    } finally {
      busy = false;
    }
    if (closed) return;
    if (from - pictureAt > DEAD_MS && !document.hidden) {
      pictureAt = from;
      on.onLost();
    }
    // The own readers work on the phone's main thread: leave time for touches.
    const rest = reader.isNative() ? 25 : Math.max(25, (performance.now() - from) * 0.3);
    // eslint-disable-next-line no-restricted-syntax -- the loop of the camera, stopped by close()
    timer = window.setTimeout(next, rest);
  }

  /** With the next new picture; after a moment also without one, to see that the camera is gone. */
  function next() {
    if (closed) return;
    let went = false;
    const go = () => {
      if (went) return;
      went = true;
      clearTimeout(timer);
      void look();
    };
    if ("requestVideoFrameCallback" in video) {
      frame = video.requestVideoFrameCallback(go);
      // eslint-disable-next-line no-restricted-syntax -- the loop of the camera, stopped by close()
      timer = window.setTimeout(go, 700);
    } else frame = requestAnimationFrame(go);
  }
  next();

  return {
    /** The picture was tapped here (0..1): read this one. */
    tap(x: number, y: number) {
      mind.tap(x, y, performance.now());
      void lens.focusOn(x, y);
    },
    torchByHand: mind.torchByHand,
    close,
  };
}
export type Session = ReturnType<typeof startSession>;
