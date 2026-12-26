/**
 * The button that leaves a question alone. When the question itself is about
 * cancelling something, a button that also says "Cancel" can be read as the
 * answer yes, so it says "Go back" there.
 */
export function leaveAloneLabel(question: unknown): string {
  return typeof question === "string" && /^\s*cancel\b/i.test(question) ? "Go back" : "Cancel";
}
