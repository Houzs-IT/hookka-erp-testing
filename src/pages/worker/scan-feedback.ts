// "I got it": buzz, beep and a green screen the moment a sticker is read, before
// any request (owner 2026-12-25, weak WiFi). Each part is best-effort.
let audio: AudioContext | null = null;

/** Call inside a tap: iOS only lets sound start from one. */
export function primeBeep() {
  try {
    audio ??= new AudioContext();
    void audio.resume();
  } catch {
    /* no sound on this phone */
  }
}

export function scanFeedback() {
  try {
    navigator.vibrate?.(80);
  } catch {
    /* no vibration (iPhone) */
  }
  try {
    if (audio) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = 1320;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + 0.12);
    }
  } catch {
    /* no sound */
  }
  const flash = document.createElement("div");
  flash.setAttribute("aria-hidden", "true");
  flash.style.cssText = "position:fixed;inset:0;z-index:100;background:#22c55e;opacity:.75;pointer-events:none;transition:opacity .25s";
  document.body.appendChild(flash);
  // eslint-disable-next-line no-restricted-syntax -- one-shot flash, outside React
  window.setTimeout(() => {
    flash.style.opacity = "0";
  }, 120);
  // eslint-disable-next-line no-restricted-syntax -- removes the flash
  window.setTimeout(() => flash.remove(), 400);
}
