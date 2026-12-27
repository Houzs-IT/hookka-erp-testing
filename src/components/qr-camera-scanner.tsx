// The camera as a box inside a page (Outsource Work on a computer). Full screen
// is components/scan-overlay.tsx; both show the same picture.

import { useEffect } from "react";
import { Flashlight, X } from "lucide-react";
import type { Taken } from "@/lib/scan/feedback";
import { useScanCamera } from "@/lib/scan/use-scan-camera";
import { ENGLISH, hintOf, noCameraText } from "@/lib/scan/words";
import { ScanPicture } from "./scan-picture";

const ROUND = "flex h-11 w-11 items-center justify-center rounded-full";

export function QrCameraScanner({ onDecode, onClose, onError, statusText }: {
  /** Goes on with the next code until the page closes it. */
  onDecode: (text: string) => Taken;
  onClose: () => void;
  onError: (message: string) => void;
  /** What became of the last code. */
  statusText?: string;
}) {
  const camera = useScanCamera({ many: true, onCode: onDecode, onNoCamera: (refused) => onError(noCameraText(refused)) });
  const { start, stop, shown } = camera;
  useEffect(() => {
    void start();
    return stop;
  }, [start, stop]);

  return (
    <div className="overflow-hidden rounded-xl border border-[#E6E0D9] bg-black shadow-sm">
      <div className="relative h-[58vh]">
        {shown ? (
          <ScanPicture camera={camera} hint={hintOf(camera, ENGLISH)} />
        ) : (
          // Nothing was scanned for a while: the camera went off by itself.
          <button type="button" onClick={() => void start()} className="absolute inset-0 w-full text-base font-semibold text-white">
            Tap to go on scanning
          </button>
        )}
        <div className="absolute right-2 top-2 flex gap-2">
          {camera.torch.has && (
            <button type="button" onClick={() => void camera.toggleTorch()} aria-label={ENGLISH.light} aria-pressed={camera.torch.on} className={`${ROUND} text-white ${camera.torch.on ? "bg-[#9C6F1E]" : "bg-black/55"}`}>
              <Flashlight className="h-5 w-5" />
            </button>
          )}
          <button type="button" onClick={onClose} aria-label="Close camera" className={`${ROUND} bg-black/55 text-white`}>
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>
      <div role="status" className="flex min-h-10 items-center justify-center bg-[#1F1D1B] px-4 py-2.5 text-center text-sm text-white">
        {statusText || "Each sticker is issued as soon as it is read."}
      </div>
    </div>
  );
}
