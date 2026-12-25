// ===========================================================================
// notification-links — pure helpers for the /m Updates → Notifications view.
//
// Notification links are computer paths (the IT Support hook writes
// `/it-support?ticket=HK-0001`; older rows carry `/sales/SO-…`, `/inventory`,
// `/finance/invoices`, …). A stored link is data, so it is never trusted as a
// URL: only a same-origin absolute path ("/x", never "//x", "http:",
// "javascript:", backslashes or whitespace) with no "." / ".." segment counts.
//   • `toMobilePath`: the phone screen for it (lib/phone-screens.ts), else null;
//   • `noticeTarget`: what a tap opens: the phone screen, else the full page,
//     else null and the caller only expands the card.
//
// No React and no config imports, so the node tests load this file directly.
// ===========================================================================
import type { Notification } from "@/types";
import { FULL_PAGE_SECTIONS, phoneScreenFor } from "./phone-screens.ts";

/** /m screens a link may already point at (first segment after /m/). */
const MOBILE_SEGMENTS = new Set([
  "sales",
  "delivery",
  "invoices",
  "inventory",
  "production",
  "announcements",
  "finance", // Phase 12 B12-12: /m/finance is a real screen (each report is gated by RouteGuard)
  "updates",
  "it-support",
]);

// A path that starts with exactly one "/", followed by safe URL characters only.
const SAFE_PATH = /^\/(?![/\\])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#]*$/;

function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

type SafeLink = { path: string; search: string; noHash: string };

/** A stored link as a safe in-app path, or null. */
function safeLink(link: unknown): SafeLink | null {
  if (typeof link !== "string") return null;
  const raw = link.trim();
  if (!raw || !SAFE_PATH.test(raw)) return null;

  const hashAt = raw.indexOf("#");
  const noHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
  const qAt = noHash.indexOf("?");
  const path = (qAt === -1 ? noHash : noHash.slice(0, qAt)).replace(/\/+$/, "") || "/";
  // No "." / ".." segments (plain or %-encoded): a link must not walk out of
  // the screen it names.
  for (const seg of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === "..") return null;
  }
  return { path, search: qAt === -1 ? "" : noHash.slice(qAt), noHash };
}

/** The phone screen for a stored notification link, or null if there is none. */
export function toMobilePath(link: unknown): string | null {
  const safe = safeLink(link);
  if (!safe) return null;
  const { path, search } = safe;

  if (underPrefix(path, "/m/it-support")) return phoneScreenFor("/it-support", search);
  if (underPrefix(path, "/m")) {
    const segment = path.split("/")[2] ?? "";
    return MOBILE_SEGMENTS.has(segment) ? path : null;
  }
  // A stored "/" or "/dashboard" says nothing about where to go.
  if (path === "/" || path === "/dashboard") return null;
  return phoneScreenFor(path, search);
}

/** Where a tap on a notice goes: the phone screen, else the full page, else nowhere. */
export function noticeTarget(link: unknown): string | null {
  const phone = toMobilePath(link);
  if (phone) return phone;
  const safe = safeLink(link);
  return safe && FULL_PAGE_SECTIONS.has(safe.path.split("/")[1] ?? "") ? safe.noHash : null;
}

/**
 * Where a phone lands when it opens a computer URL (an emailed link, a bookmark):
 * its own screen, keeping the record or the dashboard view, or null when the
 * full page itself is shown in the phone frame.
 */
export function phoneTargetForDesktopPath(pathname: string, search: string): string | null {
  return phoneScreenFor(pathname, search);
}

export type NotificationGroup = { label: string; items: Notification[] };

const GROUP_ORDER = ["Today", "Yesterday", "This Week", "Older"] as const;

/** Same buckets as the desktop /notifications page, by the device's local day. */
export function dateGroupLabel(createdAt: string, now: Date = new Date()): string {
  const t = new Date(createdAt).getTime();
  if (!Number.isFinite(t)) return "Older";
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (t >= today) return "Today";
  if (t >= today - 86400000) return "Yesterday";
  if (t >= today - 6 * 86400000) return "This Week";
  return "Older";
}

/** Rows grouped Today / Yesterday / This Week / Older, newest first, empty groups dropped. */
export function groupNotifications(
  list: readonly Notification[],
  now: Date = new Date(),
): NotificationGroup[] {
  const byNewest = [...list].sort((a, b) =>
    String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
  );
  const map = new Map<string, Notification[]>();
  for (const n of byNewest) {
    const label = dateGroupLabel(n.createdAt, now);
    const bucket = map.get(label);
    if (bucket) bucket.push(n);
    else map.set(label, [n]);
  }
  return GROUP_ORDER.filter((l) => map.has(l)).map((label) => ({ label, items: map.get(label)! }));
}

/** "Just now" / "5 min ago" / "3 hours ago" / "Yesterday" / "4 days ago" / a date. */
export function relativeTime(createdAt: string, now: Date = new Date()): string {
  const t = new Date(createdAt).getTime();
  if (!Number.isFinite(t)) return "";
  const mins = Math.floor((now.getTime() - t) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours > 1 ? "s" : ""} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(t).toLocaleDateString("en-MY", { day: "2-digit", month: "short", year: "numeric" });
}
