// How long one scan takes, step by step, for System Health. Phones report the steps
// (lib/scan/use-scan-camera.ts, pages/worker/scan-clock.ts); this sorts one day's
// reports into iPhone and Android with a usual and a slow value for each step.

export type PhoneKind = "iPhone" | "Android" | "Other";

/** Which phone sent the reports; an iPad and an iPod read codes the way an iPhone does. */
export function phoneKind(userAgent: string | null | undefined): PhoneKind {
  if (/iPhone|iPad|iPod/i.test(userAgent ?? "")) return "iPhone";
  return /Android/i.test(userAgent ?? "") ? "Android" : "Other";
}

export const SCAN_STEPS = [
  { metric: "scan_cam_ms", label: "Camera opens" },
  { metric: "scan_decode_ms", label: "First code is read" },
  { metric: "scan_qr_ms", label: "First code, a QR sticker" },
  { metric: "scan_bar_ms", label: "First code, a barcode" },
  { metric: "scan_next_ms", label: "Next code is read" },
  { metric: "scan_lookup_ms", label: "Its card shows" },
  { metric: "scan_post_ms", label: "Complete is saved" },
] as const;
/** The camera showed a picture and was closed again without reading anything. */
export const GAVE_UP = "scan_gave_up_ms";
export const SCAN_METRICS: readonly string[] = [...SCAN_STEPS.map((s) => s.metric), GAVE_UP];

export type ScanReport = { metric: string; phone: string; ms: number };
export type ScanStep = { metric: string; label: string; count: number; usualMs: number; slowMs: number };
export type ScanPhone = { phone: PhoneKind; opened: number; gaveUp: number; gaveUpMs: number; steps: ScanStep[] };
/** `cards` = how many orders it happened on: many times on one order is somebody pressing again and again. */
export type ScanRefusals = { why: string; times: number; cards: number }[];
export type ScanTimes = { day: string; phones: ScanPhone[]; refused?: ScanRefusals };

const WHY: Record<string, string> = {
  UPSTREAM_INCOMPLETE: "An earlier department has not finished",
  WRONG_DEPT: "On shift in another department",
  DEPT_SCAN_FIRST: "Department QR not scanned yet",
  NO_STEP_HERE: "No step for this department on the card",
  DEBOUNCE: "Pressed twice within seconds",
  PIC_FULL: "Two people are on it already",
  JC_NOT_PACKABLE: "Not a packing card",
  CARD_CHANGED: "Somebody changed the card at that moment",
  PO_ON_HOLD: "Order is on hold",
  PO_CANCELLED: "Order is cancelled",
  ORDER_GONE: "Order or card no longer in the system",
  CARD_GONE: "Order or card no longer in the system",
  STICKER_PIECE_GONE: "Order or card no longer in the system",
  AUTH_MISMATCH: "Signed in as somebody else",
};

/** The refused saves of a day by reason, the most frequent first. */
export function scanRefusals(rows: { code: string; path: string; n: number }[]): ScanRefusals {
  const by = new Map<string, { times: number; paths: Set<string> }>();
  for (const { code, path, n } of rows) {
    if (!path || !(n > 0)) continue;
    const why = WHY[code] ?? "Another reason";
    const one = by.get(why) ?? { times: 0, paths: new Set<string>() };
    one.times += n;
    one.paths.add(path.split("/")[3] ?? path);
    by.set(why, one);
  }
  return [...by].map(([why, o]) => ({ why, times: o.times, cards: o.paths.size })).sort((a, b) => b.times - a.times);
}

const at = (sorted: number[], share: number): number => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);

export function scanTimes(day: string, reports: ScanReport[]): ScanTimes {
  const phones = (["iPhone", "Android", "Other"] as const).map((phone): ScanPhone => {
    const own = reports.filter((r) => (r.phone === "iPhone" || r.phone === "Android" ? r.phone : "Other") === phone);
    const of = (metric: string) => own.filter((r) => r.metric === metric && Number.isFinite(r.ms)).map((r) => r.ms).sort((a, b) => a - b);
    return {
      phone,
      opened: of("scan_cam_ms").length,
      gaveUp: of(GAVE_UP).length,
      gaveUpMs: at(of(GAVE_UP), 0.5),
      steps: SCAN_STEPS.map(({ metric, label }) => {
        const all = of(metric);
        return { metric, label, count: all.length, usualMs: at(all, 0.5), slowMs: at(all, 0.9) };
      }),
    };
  });
  return { day, phones: phones.filter((p) => p.gaveUp > 0 || p.steps.some((s) => s.count > 0)) };
}
