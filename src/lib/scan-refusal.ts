// What the office scan page does with a scan the server refused. fetchJson
// throws on 400 / 409 / 429, so the server's answer has to be read off the error.
import { FetchJsonError } from "./fetch-json";
import { asSequenceLockRefusal, type SequenceLockRefusal } from "./sequence-unlock";

type ScanRefusal = {
  success: false;
  error: string;
  code?: string;
  data?: { jobCard?: unknown };
};

/**
 * The server's answer. When none came back (status 0), e.message says the scan
 * may already be recorded: "try again" would be wrong, because the same worker
 * is then refused and the next one would be booked as the second person.
 */
export function refusedScan(e: unknown): ScanRefusal {
  if (!(e instanceof FetchJsonError)) throw e;
  // e.message is the server's sentence, with technical text already replaced.
  return { ...(e.body as object | undefined), success: false, error: e.message };
}

export function describeScanRefusal(data: { code?: string; error?: string }): {
  sequence: SequenceLockRefusal | null;
  message: string;
} {
  const sequence = asSequenceLockRefusal(data);
  if (sequence) return { sequence, message: data.error || "An earlier step is not finished." };
  let message = data.error || "Failed to record scan.";
  if (data.error === "Max 2 PICs already recorded for this job card") {
    message = "This QR has already been scanned by 2 workers. No more scans allowed.";
  } else if (data.code === "ALREADY_PIC1") {
    message = "You are already PIC1 on this job card. A second scan must come from a different worker.";
  } else if (data.code === "ALREADY_PIC2") {
    message = "You are already PIC2 on this job card. No further action needed.";
  } else if (data.code === "DEBOUNCE") {
    message = "This QR was just scanned. Please wait a moment before scanning again.";
  }
  return { sequence: null, message };
}
