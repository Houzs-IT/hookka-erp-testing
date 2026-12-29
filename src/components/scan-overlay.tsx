// The camera over the whole screen, the same for every scanner of the app: the
// picture, what became of the last code, and the page's own buttons under the
// thumb. It stays open from sticker to sticker.

import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Flashlight, X } from "lucide-react";
import type { ScanCamera } from "@/lib/scan/use-scan-camera";
import { ENGLISH, hintOf, type CameraWords, type Said } from "@/lib/scan/words";
import { ScanPicture } from "./scan-picture";

const TONE: Record<Said["tone"], string> = {
  ok: "bg-[#16803c] text-white",
  again: "bg-[#f5b301] text-black",
  no: "bg-[#c22f22] text-white",
};
const ROUND = "flex h-12 w-12 shrink-0 items-center justify-center rounded-full";

export function ScanOverlay({ camera, title, said, words = ENGLISH, problem, onRetry, onClose, children }: {
  camera: ScanCamera;
  title: string;
  said?: Said | null;
  words?: CameraWords;
  /** No camera: shown in place of the picture. Left out where the page says it itself. */
  problem?: string;
  onRetry?: () => void;
  onClose: () => void;
  /** Buttons under the picture. */
  children?: ReactNode;
}) {
  const isOpen = camera.shown || !!problem;
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden"; // the page behind stays where it is
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = before;
      document.removeEventListener("keydown", onKey);
    };
  }, [isOpen, onClose]);
  if (!isOpen) return null;

  // On <body>: no header or tab bar of the page can lie over it. Held sideways the
  // phone is too low for three rows, so they stand next to each other.
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-[100] flex flex-col bg-black text-white [@media(max-height:480px)]:flex-row">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-[max(0.5rem,calc(env(safe-area-inset-top,0px)+var(--review-strip,0px)))] [@media(max-height:480px)]:w-20 [@media(max-height:480px)]:flex-col [@media(max-height:480px)]:px-2">
        <p className="min-w-0 flex-1 break-words text-base font-bold leading-relaxed [@media(max-height:480px)]:text-sm">{title}</p>
        {camera.torch.has && (
          <button type="button" onClick={() => void camera.toggleTorch()} aria-label={words.light} aria-pressed={camera.torch.on} className={`${ROUND} ${camera.torch.on ? "bg-[#f5b301] text-black" : "bg-white/15"}`}>
            <Flashlight className="h-6 w-6" />
          </button>
        )}
        <button type="button" onClick={onClose} aria-label={words.close} className={`${ROUND} bg-white/15`}>
          <X className="h-6 w-6" />
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        {problem ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
            <p className="max-w-sm text-lg font-semibold leading-relaxed">{problem}</p>
            {onRetry && (
              <button type="button" onClick={onRetry} className="min-h-12 rounded-xl bg-white px-6 text-base font-bold text-black">
                Try again
              </button>
            )}
          </div>
        ) : (
          <ScanPicture camera={camera} hint={hintOf(camera, words)} />
        )}
        {said && (
          <p role="status" className={`pointer-events-none absolute inset-x-3 bottom-3 whitespace-pre-line break-words rounded-xl px-4 py-3 text-center text-lg font-bold leading-relaxed ${TONE[said.tone]}`}>
            {said.text}
          </p>
        )}
      </div>

      <div className="mx-auto flex w-full max-w-md shrink-0 flex-col gap-2 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 [@media(max-height:480px)]:w-60 [@media(max-height:480px)]:justify-center">
        {children}
      </div>
    </div>,
    document.body,
  );
}
