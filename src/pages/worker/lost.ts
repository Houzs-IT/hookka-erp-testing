// Why a request of the worker phone got no usable answer.
import type { Lost } from "./scan-types";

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
  if (e instanceof Error && e.name === "AbortError") return "slow"; // api-client gives up after 30 s
  return e instanceof TypeError ? "line" : "busy";
}
