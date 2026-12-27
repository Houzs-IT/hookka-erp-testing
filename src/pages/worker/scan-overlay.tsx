// The worker's camera screen: the shared picture (components/scan-overlay.tsx) in
// the worker's language, with Complete, "One by one / Scan many" and "Type number"
// under the thumb.
import { ScanOverlay } from "@/components/scan-overlay";
import type { ScanCamera } from "@/lib/scan/use-scan-camera";
import type { Said } from "@/lib/scan/words";
import type { T } from "./scan-types";

export function WorkerScanOverlay({ t, camera, title, said, main, many, onMany, onType, onClose }: {
  t: T;
  camera: ScanCamera;
  title: string;
  said: Said | null;
  /** The one big button: Complete, or put the boxes on the rack. */
  main?: { label: string; onClick: () => void; busy?: boolean };
  many: boolean;
  /** Left out while a rack is filled: there it always goes on. */
  onMany?: (many: boolean) => void;
  onType: () => void;
  onClose: () => void;
}) {
  const words = {
    opening: t("scan.opening"),
    aim: t("scan.aimHint"),
    stuck: t("scan.notReading"),
    light: t("scan.light"),
    close: t("common.close"),
  };
  return (
    <ScanOverlay camera={camera} title={title} said={said} words={words} onClose={onClose}>
      {main && (
        <button type="button" disabled={main.busy} onClick={main.onClick} className="min-h-16 w-full rounded-2xl bg-[#22c55e] px-4 py-2 text-xl font-bold leading-relaxed text-black active:bg-[#16a34a] disabled:opacity-60">
          {main.label}
        </button>
      )}
      {onMany && (
        <div role="radiogroup" aria-label={t("scan.title")} className="flex gap-1 rounded-2xl bg-white/15 p-1">
          {[false, true].map((on) => (
            <button key={String(on)} type="button" role="radio" aria-checked={many === on} onClick={() => onMany(on)} className={`min-h-12 flex-1 rounded-xl px-2 py-1 text-base font-bold leading-relaxed ${many === on ? "bg-white text-black" : "text-white"}`}>
              {t(on ? "scan.many" : "scan.oneByOne")}
            </button>
          ))}
        </div>
      )}
      <button type="button" onClick={onType} className="min-h-11 w-full px-4 py-1 text-base font-semibold leading-relaxed text-white/90 underline underline-offset-4">
        {t("scan.typeNumber")}
      </button>
    </ScanOverlay>
  );
}
