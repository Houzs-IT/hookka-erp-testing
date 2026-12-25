/** A list that is still coming, could not be read, or is here. */
export type Load = "loading" | "failed" | "ready";
export const loadState = (hasData: boolean, error: string | null): Load => (hasData ? "ready" : error ? "failed" : "loading");
