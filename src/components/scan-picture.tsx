// What the camera sees, with the line that says which code counts. A sheet has
// many barcodes: the one under the line is read when the line rests on it, and
// the line fills up green meanwhile. A tap reads what was tapped.
//
// The outline follows the code in every picture, so it is moved by hand and not
// drawn again by React.

import { useEffect, useRef, type PointerEvent } from "react";
import { coverOf } from "@/lib/scan/cover";
import type { ScanCamera } from "@/lib/scan/use-scan-camera";

const CORNERS = [
  "left-0 top-0 border-l-4 border-t-4 rounded-tl-lg",
  "right-0 top-0 border-r-4 border-t-4 rounded-tr-lg",
  "left-0 bottom-0 border-b-4 border-l-4 rounded-bl-lg",
  "right-0 bottom-0 border-b-4 border-r-4 rounded-br-lg",
];

export function ScanPicture({ camera, hint }: { camera: ScanCamera; hint?: string }) {
  const { video, show, tap } = camera.picture;
  const frame = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLSpanElement>(null);
  const ring = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const view: Parameters<typeof show>[0]["view"] = ({ box, rest }) => {
      const v = video.current;
      const f = frame.current;
      const o = outline.current;
      if (!v || !f || !o) return;
      if (fill.current) fill.current.style.transform = `scaleX(${rest})`;
      if (!box || !v.videoWidth) {
        o.style.opacity = "0";
        return;
      }
      const at = f.getBoundingClientRect();
      const cover = coverOf({ width: v.videoWidth, height: v.videoHeight }, v.getBoundingClientRect());
      const mid = cover.onto(box.x, box.y);
      const w = box.width * cover.width + 14;
      const h = box.height * cover.height + 14;
      o.style.width = `${w}px`;
      o.style.height = `${h}px`;
      o.style.transform = `translate(${mid.x - at.left - w / 2}px, ${mid.y - at.top - h / 2}px) rotate(${box.angle}deg)`;
      o.style.borderColor = rest >= 1 ? "#22c55e" : "#ffffff";
      o.style.opacity = "1";
    };
    const missed = () => {
      if (ring.current) ring.current.style.borderColor = "#f87171";
    };
    return show({ view, missed });
  }, [show, video]);

  const onTap = (e: PointerEvent) => {
    const v = video.current;
    const f = frame.current;
    if (!v?.videoWidth || !f) return;
    const at = coverOf({ width: v.videoWidth, height: v.videoHeight }, v.getBoundingClientRect()).into(e.clientX, e.clientY);
    tap(at.x, at.y);
    const r = ring.current;
    if (!r) return;
    const box = f.getBoundingClientRect();
    r.style.left = `${e.clientX - box.left}px`;
    r.style.top = `${e.clientY - box.top}px`;
    r.style.borderColor = "#ffffff";
    r.getAnimations().forEach((a) => a.cancel());
    r.animate([{ opacity: 1, scale: "1.5" }, { opacity: 1, scale: "1", offset: 0.15 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }], 1700);
  };

  return (
    <div ref={frame} onPointerUp={onTap} className="absolute inset-0 touch-none select-none overflow-hidden bg-black">
      {/* A phone that cannot zoom shows the picture larger instead: people then hold
          it far enough away for a sharp picture. */}
      <video
        ref={video}
        playsInline
        muted
        className="absolute inset-0 h-full w-full object-cover pointer-coarse:data-[larger=yes]:scale-[1.7]"
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <div className="relative aspect-square w-[min(46vw,46vh)] max-w-[300px]">
          {CORNERS.map((c) => (
            <span key={c} className={`absolute h-9 w-9 border-white/90 ${c}`} />
          ))}
        </div>
        <div className="absolute h-1 w-[80%] max-w-[520px] overflow-hidden rounded-full bg-white/70 shadow-[0_0_4px_rgba(0,0,0,.6)]">
          <span ref={fill} className="block h-full w-full rounded-full bg-[#22c55e]" style={{ transform: "scaleX(0)" }} />
        </div>
      </div>
      <div
        ref={outline}
        className="pointer-events-none absolute left-0 top-0 rounded-lg border-4 opacity-0 transition-opacity duration-150"
      />
      <span ref={ring} className="pointer-events-none absolute -ml-9 -mt-9 h-[72px] w-[72px] rounded-full border-4 opacity-0" />
      {hint && (
        <p role="status" className="pointer-events-none absolute inset-x-4 top-4 text-center">
          <span className="inline-block rounded-xl bg-black/70 px-4 py-2 text-base font-semibold leading-relaxed text-white">{hint}</span>
        </p>
      )}
    </div>
  );
}
