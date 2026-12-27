// What just happened with the rack, in the reader's own language. The same on the
// worker's Scan page and on the page a rack's QR opens.
import type { RackEvent } from "@/lib/scan/rack-list";
import type { CameraWords, Said } from "@/lib/scan/words";
import { workerError } from "@/lib/worker-i18n";

type T = (id: string) => string;

export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{([a-zA-Z]+)\}/g, (all, key: string) => (key in values ? String(values[key]) : all));

export const cameraWords = (t: T): CameraWords => ({
  opening: t("scan.opening"),
  aim: t("scan.aimHint"),
  stuck: t("scan.notReading"),
  light: t("scan.light"),
  close: t("common.close"),
});

export function rackSaid(t: T, e: RackEvent): Said {
  switch (e.what) {
    case "added":
      return { tone: "ok", text: [`✓ ${e.name}`, e.from && fill(t("scan.rackFrom"), { rack: e.from })].filter(Boolean).join("\n") };
    case "already":
      return { tone: "again", text: [t("scan.batchAlready"), e.name].filter(Boolean).join("\n") };
    case "here":
      return { tone: "again", text: `${fill(t("scan.rackHere"), { rack: e.from })}\n${e.name}` };
    case "saved":
      return { tone: "ok", text: `✓ ${fill(t("scan.stockInDone"), { n: e.n, rack: e.rack })}\n${t("scan.rackNext")}` };
    case "failed":
      return { tone: "no", text: e.error === "RACK_GONE" ? t("scan.notFoundTitle") : workerError(t, e.error, t("scan.stockInFail")) };
    case "boxGone":
      return { tone: "no", text: [t("scan.rackBoxGone"), ...e.names].join("\n") };
    case "unknown":
      return { tone: "no", text: `${t("scan.notFoundTitle")}\n${t("scan.notFoundBody")}` };
    case "noRack":
      return { tone: "no", text: t("scan.notFoundTitle") };
    case "full":
      return { tone: "no", text: t("scan.rackFull") };
    case "noLine":
      return { tone: "no", text: `${t("scan.noLineTitle")}\n${t("scan.rackNoLine")}` };
  }
}
