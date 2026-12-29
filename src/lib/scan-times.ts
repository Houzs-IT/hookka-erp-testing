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
export type ScanTimes = { day: string; phones: ScanPhone[] };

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
