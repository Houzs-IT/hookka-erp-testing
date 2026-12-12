// The desktop page files are copies of the Houzs IT Hub's (frontend/src/pages/meetings), which
// import their helpers from "./meetings". Here they come from src/lib/meetings.ts, which the
// phone screens share: where the hub changed a helper (weeks start Monday, "9:00 AM" times, the
// Work week view), lib keeps the phone's version and adds the hub's under a new name, and this
// file gives it the hub's name for the desktop page only.
export * from "@/lib/meetings";
export {
  startOfMondayWeek as startOfWeek,
  fmtClock as fmtTime,
  fmtClockRange as fmtRange,
  busyClockSentences as busySentences,
  CALENDAR_VIEWS as VIEWS,
  isCalendarView as isView,
} from "@/lib/meetings";
export type { CalendarView as CalView } from "@/lib/meetings";
import type { Meeting } from "@/lib/meetings";

/** A meeting's status pill, in Hookka's colours. */
export const STATUS_TONE = {
  live: "bg-green-50 text-accent-green",
  ended: "bg-stone-white text-text-secondary",
  scheduled: "bg-taupe-10 text-taupe-dark",
} satisfies Record<Meeting["status"], string>;
