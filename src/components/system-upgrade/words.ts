// The words of a maintenance, the same in every system of the group. English only.

export const SYSTEM_NAME = "Hookka ERP";

export const WORDS = {
  title: "Under maintenance",
  back: "Back around",
  text: "This page opens by itself when it is ready. No need to refresh.",
  late: "It is taking a little longer than expected.",
  typed: "What you typed is still here. Please keep this page open.",
  refused: "Your last press was not accepted. When the system opens, check the list before you press again.",
  clockIn: "Clocking in or out? Please tell HR your time.",
  save: "Save your work now.",
  prepare: "The system cannot be used then. Please finish your work before it starts.",
  workOn: "You can work as usual.",
  reopened: "The system is open again. Please save your work.",
  testing: "Testing during maintenance. Changes are real.",
  wrongCode: "This code does not work for this maintenance.",
  noAnswer: "No answer. Please try again.",
} as const;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAY_MS = 24 * 60 * 60_000;

/** One moment in Malaysian time: "Sat 9 Jan" and "10:00 pm". Worked out here, so a phone's own clock zone does not matter. */
export function spoken(at: number): { day: string; time: string } {
  const my = new Date(at + 8 * 60 * 60_000);
  const h = my.getUTCHours();
  return {
    day: `${DAYS[my.getUTCDay()]} ${my.getUTCDate()} ${MONTHS[my.getUTCMonth()]}`,
    time: `${h % 12 || 12}:${String(my.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`,
  };
}

/** The time, with the day whenever it is not today. */
export function clockTime(at: number, now: number): string {
  const { day, time } = spoken(at);
  return day === spoken(now).day ? time : `${day}, ${time}`;
}

export function plannedOn(startsAt: number, endsAt: number | null): string {
  const from = spoken(startsAt);
  if (endsAt === null) return `Maintenance on ${from.day}, from ${from.time}.`;
  const to = spoken(endsAt);
  return `Maintenance on ${from.day}, ${from.time} to ${endsAt - startsAt < DAY_MS ? to.time : `${to.day}, ${to.time}`}.`;
}

export const cancelledOn = (startsAt: number): string => `Maintenance on ${spoken(startsAt).day} is cancelled.`;
export const startsAtWords = (time: string): string => `Maintenance starts at ${time}.`;
export const minutesLeft = (ms: number): string => `${Math.max(1, Math.ceil(ms / 60_000))} min`;
/** Keeps "10:00 pm" on one line of a narrow phone. */
export const oneTime = (words: string): string => words.replace(/ (am|pm)\b/g, "\u00a0$1");
