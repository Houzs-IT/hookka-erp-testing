// A phone punch saved without a location (owner 2026-12-27). One rule for the server, the efficiency report and
// both office screens. A phone punch is one with its selfie; a time the office keyed has neither selfie nor
// location and is not marked.

/** What the phone said when it gave no position: not allowed, no position (location off or no signal), no answer in time. */
export const NO_LOCATION_REASONS = ["denied", "unavailable", "timeout"] as const;
export type NoLocationReason = (typeof NO_LOCATION_REASONS)[number];

export function parseNoLocationReason(v: unknown): NoLocationReason | null {
  return NO_LOCATION_REASONS.find((r) => r === v) ?? null;
}

export function punchWithoutLocation(time: unknown, hasPhoto: unknown, lat: unknown, lng: unknown): boolean {
  return !!time && !!hasPhoto && !(Number.isFinite(lat) && Number.isFinite(lng));
}

export type LocationMarkRow = {
  clockIn?: string | null;
  clockOut?: string | null;
  clockInLat?: number | null;
  clockInLng?: number | null;
  clockOutLat?: number | null;
  clockOutLng?: number | null;
  hasClockInPhoto?: boolean;
  hasClockOutPhoto?: boolean;
  clockInNoLocation?: string | null;
  clockOutNoLocation?: string | null;
};

export function noLocationPunches(r: LocationMarkRow): { which: "in" | "out"; reason: NoLocationReason | null }[] {
  const out: { which: "in" | "out"; reason: NoLocationReason | null }[] = [];
  if (punchWithoutLocation(r.clockIn, r.hasClockInPhoto, r.clockInLat, r.clockInLng)) {
    out.push({ which: "in", reason: parseNoLocationReason(r.clockInNoLocation) });
  }
  if (punchWithoutLocation(r.clockOut, r.hasClockOutPhoto, r.clockOutLat, r.clockOutLng)) {
    out.push({ which: "out", reason: parseNoLocationReason(r.clockOutNoLocation) });
  }
  return out;
}

const REASON_WORDS: Record<NoLocationReason, string> = {
  denied: "not allowed on the phone",
  unavailable: "location off or no signal",
  timeout: "no signal in time",
};

/** Office words: "Clock in: not allowed on the phone. Clock out: reason not given". Empty when both punches have one. */
export function noLocationDetail(r: LocationMarkRow): string {
  return noLocationPunches(r)
    .map((p) => `Clock ${p.which}: ${p.reason ? REASON_WORDS[p.reason] : "reason not given"}`)
    .join(". ");
}
