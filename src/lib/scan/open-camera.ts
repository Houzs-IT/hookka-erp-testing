// Opens the camera at the back of the phone.

/** The camera was refused: only the person can allow it again. */
export const isRefused = (error: unknown): boolean =>
  error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");

export async function openCamera(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera");
  // The phone's own reader works through the whole picture: full HD, zoomed in,
  // shows it as much as a larger picture and is read twice as often. The own
  // readers cut out what they need from the largest picture there is.
  const small = "BarcodeDetector" in window;
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: "environment" },
      width: { ideal: small ? 1920 : 2560 },
      height: { ideal: small ? 1080 : 1440 },
    },
    audio: false,
  });
  opened.add(stream);
  return stream;
}

const opened = new Set<MediaStream>();
/** A camera of this app is open. A new version does not reload over it. */
export const cameraLive = (): boolean => [...opened].some(isLive);

export const isLive = (stream: MediaStream | null): stream is MediaStream =>
  !!stream && stream.getVideoTracks().some((t) => t.readyState === "live");

export function closeCamera(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop());
}
