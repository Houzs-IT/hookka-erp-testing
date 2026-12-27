// What the worker hears and feels, like a courier's scanner (owner 2026-12-27):
//   read      one high beep, one buzz, the screen flashes green
//   again     two short lower beeps: this one is already in the list
//   no        two low tones: not allowed, or not known; the screen says why
//   saved     a tone that goes up: Complete was saved
//
// A phone plays sound only after a touch, so the first touch anywhere in the app
// opens it (armSound). An iPhone web page cannot buzz; its newer systems give a
// small tap when a switch is turned, so a hidden switch is turned instead.

export type Signal = "read" | "again" | "no" | "saved";

/** What a page did with a code. done = the camera stops, more = the next one, please. */
export type Taken = "done" | "more" | "again" | "no";

/** Pitch, start and length in seconds. */
const TONES: Record<Signal, [number, number, number][]> = {
  read: [[2700, 0, 0.08]],
  again: [[1350, 0, 0.06], [1350, 0.11, 0.06]],
  no: [[330, 0, 0.16], [330, 0.22, 0.2]],
  saved: [[1760, 0, 0.08], [2640, 0.09, 0.14]],
};
const BUZZ: Record<Signal, number | number[]> = { read: 70, again: [30, 60, 30], no: [120, 80, 120], saved: [40, 60, 90] };
const COLOURS: Record<Signal, string> = { read: "#22c55e", again: "#f59e0b", no: "#dc2626", saved: "#22c55e" };

let audio: AudioContext | null = null;
let armed = false;

/** Call inside a touch: opens the sound. */
export function primeSound() {
  try {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    audio ??= new Context();
    if (audio.state !== "running") void audio.resume().catch(() => {});
  } catch {
    /* no sound on this phone */
  }
}

/** The first touch on the page opens the sound; later ones wake it up again. */
export function armSound() {
  if (armed || typeof document === "undefined") return;
  armed = true;
  for (const touch of ["touchend", "click", "keydown"]) {
    document.addEventListener(touch, () => (!audio || audio.state !== "running") && primeSound(), { capture: true, passive: true });
  }
}

/** With the camera open the beep is heard also when the iPhone's side switch is on silent. */
export function soundForScanning(on: boolean) {
  try {
    const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (session) session.type = on ? "playback" : "auto";
  } catch {
    /* only newer iPhones have it */
  }
}

/** A small tap on iPhones without `vibrate`: turning a switch gives one. */
function tapIPhone() {
  const label = document.createElement("label");
  label.setAttribute("aria-hidden", "true");
  label.style.display = "none";
  const knob = document.createElement("input");
  knob.type = "checkbox";
  knob.setAttribute("switch", "");
  label.appendChild(knob);
  document.head.appendChild(label);
  label.click();
  label.remove();
}

export function buzz(signal: Signal) {
  try {
    if (typeof navigator.vibrate === "function") navigator.vibrate(BUZZ[signal]);
    else tapIPhone();
  } catch {
    /* feeling it is a help, never a must */
  }
}

export function beep(signal: Signal) {
  if (!audio) return;
  try {
    if (audio.state !== "running") void audio.resume().catch(() => {});
    for (const [pitch, start, length] of TONES[signal]) {
      const from = audio.currentTime + start;
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      // Square cuts through the noise of the floor; low tones stay soft enough.
      tone.type = pitch > 1000 ? "square" : "sawtooth";
      tone.frequency.value = pitch;
      volume.gain.setValueAtTime(0.0001, from);
      volume.gain.exponentialRampToValueAtTime(0.25, from + 0.006);
      volume.gain.setValueAtTime(0.25, from + length - 0.015);
      volume.gain.exponentialRampToValueAtTime(0.0001, from + length);
      tone.connect(volume).connect(audio.destination);
      tone.start(from);
      tone.stop(from + length + 0.02);
    }
  } catch {
    /* no sound */
  }
}

/** The whole screen for a moment: seen from the corner of the eye. */
function flash(signal: Signal) {
  if (typeof document === "undefined") return;
  const sheet = document.createElement("div");
  sheet.setAttribute("aria-hidden", "true");
  sheet.style.cssText = `position:fixed;inset:0;z-index:100;background:${COLOURS[signal]};opacity:.55;pointer-events:none;transition:opacity .25s`;
  document.body.appendChild(sheet);
  // eslint-disable-next-line no-restricted-syntax -- one-shot flash, outside React
  setTimeout(() => {
    sheet.style.opacity = "0";
  }, 90);
  // eslint-disable-next-line no-restricted-syntax -- removes the flash
  setTimeout(() => sheet.remove(), 380);
}

/** Sound, buzz and colour together, before any request. */
export function signal(what: Signal) {
  buzz(what);
  beep(what);
  flash(what);
}
