// The words around the camera. English is for the office pages and the public
// rack page; the worker app hands in its own language.

import type { ScanCamera } from "./use-scan-camera";

/** What became of the last code. again = nothing to do, it was there already. */
export interface Said {
  text: string;
  tone: "ok" | "again" | "no";
}

export interface CameraWords {
  opening: string;
  aim: string;
  /** Nothing can be read for a while: what helps. */
  stuck: string;
  light: string;
  close: string;
}

export const ENGLISH: CameraWords = {
  opening: "Opening the camera…",
  aim: "Put the line on the code and hold still.",
  stuck: "Not reading? Hold the phone about a hand span above the code, straight. Press creased plastic flat. Or tap the code on the screen.",
  light: "Light",
  close: "Close",
};

export const hintOf = (camera: ScanCamera, words: CameraWords): string =>
  !camera.ready ? words.opening : camera.stuck ? words.stuck : words.aim;

export const noCameraText = (refused: boolean): string =>
  refused
    ? "Camera blocked. Allow the camera for this site in the phone's settings, then try again."
    : "Could not open the camera. Close other apps that use it, then try again.";
