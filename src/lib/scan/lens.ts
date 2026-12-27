// The camera behind the scanner: how far it zooms, where it focuses, its light.
//
// A phone lens is sharp from about 10 to 20 cm on. Without zoom a sticker looks
// small at that distance, so people come closer, and from there the picture is
// soft: "it reads only while I move the phone". So the camera starts at the zoom
// that shows a sticker large from a distance the lens can focus.
//
// iPhones with several lenses report a zoom from 0.5: that is the very wide lens,
// which shows everything half as big and mostly cannot focus near. Never below 1.
//
// applyConstraints gives a promise, and it is refused in normal use (a lens
// without that control, a camera that was just closed): every call swallows it.

interface Range {
  min: number;
  max: number;
}
interface LensAbilities {
  zoom?: Range;
  torch?: boolean;
  focusMode?: string[];
  focusDistance?: Range;
}
type Wish = { zoom?: number; torch?: boolean; focusMode?: string; focusDistance?: number; pointsOfInterest?: { x: number; y: number }[] };

/** Smooth steps: the picture grows, it does not jump. */
const STEP = 1.07;
const STEP_MS = 90;
const MOST = 4;

const range = (r: unknown): Range | null => {
  const { min, max } = (r ?? {}) as Partial<Range>;
  return typeof min === "number" && typeof max === "number" && max > min ? { min, max } : null;
};

/** The zoom to start with. `nearest` = nearest sharp distance in metres. */
export function startZoom(zoom: Range, nearest?: number): number {
  // At `nearest` plus a quarter, a 3 cm sticker fills about half of the width.
  const want = nearest && nearest > 0.02 && nearest < 1 ? (1.25 * nearest) / 0.075 : 2;
  return Math.min(zoom.max, Math.max(zoom.min, 1, Math.min(2.5, Math.max(1.5, want))));
}

/** Where to go from `zoom` when a code of this share of the picture width was found but not read. */
export function wantedZoom(zoom: number, share: number, limits: Range): number {
  const most = Math.min(limits.max, MOST);
  const least = Math.max(limits.min, 1);
  if (share <= 0) return zoom;
  if (share < 0.3) return Math.min(most, Math.max(least, (zoom * 0.48) / share));
  if (share > 0.8) return Math.max(least, Math.min(most, (zoom * 0.6) / share));
  return zoom;
}

export function createLens(track: MediaStreamTrack | null) {
  let abilities: LensAbilities = {};
  try {
    abilities = (track?.getCapabilities?.() ?? {}) as LensAbilities;
  } catch {
    /* a camera that tells nothing is used as it is */
  }
  const limits = range(abilities.zoom);
  const modes = Array.isArray(abilities.focusMode) ? abilities.focusMode : [];
  const nearest = abilities.focusDistance?.min;
  const from = limits ? startZoom(limits, nearest) : 1;
  let zoom = from;
  let goal = from;
  let at = { x: 0.5, y: 0.5 };
  let lastStep = 0;
  let busy = false;
  let lit = false;

  const ask = (wish: Wish): Promise<boolean> =>
    track
      ? track.applyConstraints({ advanced: [wish as MediaTrackConstraintSet] }).then(
          () => true,
          () => false,
        )
      : Promise.resolve(false);

  /** Zoom and focus point go together: a new zoom clears the point. */
  const set = (extra: Wish = {}): Promise<boolean> =>
    ask({
      ...(limits ? { zoom } : {}),
      ...(modes.includes("continuous") ? { focusMode: "continuous", pointsOfInterest: [at] } : {}),
      ...(lit ? { torch: true } : {}),
      ...extra,
    });

  return {
    canZoom: !!limits,
    hasTorch: !!abilities.torch,
    zoom: () => zoom,
    startsAt: from,
    /** Every time the picture comes on the screen: the same start for every sticker. */
    reset(light = false) {
      zoom = from;
      goal = from;
      at = { x: 0.5, y: 0.5 };
      lit = light && !!abilities.torch;
      return set();
    },
    async torch(on: boolean) {
      const done = await set({ torch: on });
      if (done) lit = on;
      return done;
    },
    isLit: () => lit,
    /** Focus and light on this place (0..1 of the picture); phones that cannot, ignore it. */
    async focusOn(x: number, y: number) {
      at = { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
      if (modes.includes("continuous")) await set();
    },
    /** Held still, some lenses rest on a soft picture: one push, then free again. */
    async nudge() {
      if (busy || !modes.includes("manual") || !range(abilities.focusDistance)) return;
      busy = true;
      try {
        await ask({ focusMode: "manual", focusDistance: Math.max(nearest ?? 0, 0.16) });
        // eslint-disable-next-line no-restricted-syntax -- the lens needs a moment to move
        await new Promise((done) => setTimeout(done, 260));
        await set();
      } finally {
        busy = false;
      }
    },
    /** A code of this share of the width is there but cannot be read: come nearer, or back. */
    aimFor(share: number) {
      if (limits) goal = wantedZoom(zoom, share, limits);
    },
    /** Nothing in the picture any more: slowly back to where it started. */
    home() {
      goal = from;
    },
    /** One small step towards the wanted zoom; called with every picture. */
    step(now: number) {
      if (!limits || busy || Math.abs(goal / zoom - 1) < 0.02 || now - lastStep < STEP_MS) return;
      lastStep = now;
      zoom = goal > zoom ? Math.min(goal, zoom * STEP) : Math.max(goal, zoom / STEP);
      busy = true;
      void set().finally(() => {
        busy = false;
      });
    },
    /** It was read: stay where it is. */
    stay() {
      goal = zoom;
    },
  };
}
export type Lens = ReturnType<typeof createLens>;
