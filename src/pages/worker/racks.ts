// The warehouse's racks as last read: shown at once, read again behind.
import { workerFetch } from "@/layouts/WorkerLayout";

export type Rack = { id?: string; rack: string; occupied: boolean };

let known: Rack[] = [];
export const knownRacks = (): Rack[] => known;

/** Reads them again. With no answer the last list stays. */
export async function loadRacks(): Promise<Rack[]> {
  try {
    const res = await workerFetch("/api/worker/racks");
    const j = (await res.json()) as { success?: boolean; data?: Rack[] };
    if (j.success && Array.isArray(j.data)) {
      // The server sorts as text (Rack 10 before Rack 2).
      known = [...j.data].sort((a, b) => a.rack.localeCompare(b.rack, undefined, { numeric: true }));
    }
  } catch {
    /* no line: the last list */
  }
  return known;
}
