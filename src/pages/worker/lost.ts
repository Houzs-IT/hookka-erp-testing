// Why a request of the worker phone got no usable answer, and the words for it.
import type { Lost, T } from "./scan-types";

export class LostAnswer extends Error {
  readonly why: Lost;
  constructor(status: number) {
    super(`no answer (${status})`);
    this.why = status === 401 || status === 403 ? "signIn" : "busy"; // 403 = this account is closed: sign-in says so
  }
}

/** The error it threw, or the status it came back with. */
export function whyLost(e: unknown): Lost {
  if (e instanceof LostAnswer) return e.why;
  if (e instanceof Error && e.name === "AbortError") return "slow"; // api-client gave up waiting (api-timeout.ts)
  return e instanceof TypeError ? "line" : "busy";
}

/** Nothing could be loaded. */
export const lostTitle = (t: T, why?: Lost): string =>
  t(why === "line" ? "scan.noLineTitle" : why === "slow" ? "scan.slowTitle" : why === "signIn" ? "scan.signInTitle" : "scan.busyTitle");

/** Something was not saved: no internet, or it did not work. */
export function notSavedLine(t: T, e: unknown): string {
  const why = whyLost(e);
  return t(why === "line" || why === "slow" ? "scan.notSentTitle" : "common.error");
}
