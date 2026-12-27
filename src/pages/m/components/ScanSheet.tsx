// The scan icon in a list header of the office phone: reads one QR code and hands
// it to the list, which opens that document. The camera screen is the one of the
// worker app and the rack page (components/scan-overlay.tsx).

import { useEffect, useState } from "react";
import { ScanOverlay } from "@/components/scan-overlay";
import { parseRackQr } from "@/lib/qr-utils";
import { useScanCamera } from "@/lib/scan/use-scan-camera";
import { noCameraText, type Said } from "@/lib/scan/words";

/** A link or a rack label. The barcode of a schedule row belongs to no document. */
const opensSomething = (text: string) => /^(https?:\/\/|\/)/i.test(text.trim()) || !!parseRackQr(text);

export function ScanSheet({ open, onClose, onResult, title = "Scan QR code" }: {
  open: boolean;
  onClose: () => void;
  /** Called once with what was read; the list decides what to do with it. */
  onResult: (value: string) => void;
  title?: string;
}) {
  const [said, setSaid] = useState<Said | null>(null);
  const [problem, setProblem] = useState("");
  const camera = useScanCamera({
    many: false,
    onCode(text) {
      if (!opensSomething(text)) {
        setSaid({ tone: "no", text: "This code belongs to no document. Scan the QR code of a document or a rack." });
        return "no";
      }
      onResult(text);
      return "done";
    },
    onNoCamera: (refused) => setProblem(noCameraText(refused)),
    onSelfStop: onClose, // or the list still takes the scanner for open, and its scan icon does nothing
  });
  const { start, stop } = camera;
  useEffect(() => {
    if (!open) return;
    void start();
    return () => {
      stop();
      setSaid(null);
      setProblem("");
    };
  }, [open, start, stop]);
  const retry = () => {
    setProblem("");
    void start();
  };

  return <ScanOverlay camera={camera} title={title} said={said} problem={problem} onRetry={retry} onClose={onClose} />;
}
