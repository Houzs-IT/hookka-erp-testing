import type { OutsourceIssue } from "@/api/lib/outsource-issue";
import { todayYmdMY } from "@/lib/utils";
import { saveWorkerCopy, signedInWorker, workerCopy } from "@/lib/worker-copies";
import { useWorkerAnswer } from "./use-worker-answer";

type Tasks = { incomplete: OutsourceIssue[]; completedRecent: OutsourceIssue[] };

const read = (answer: unknown): Tasks | null => {
  const data = (answer as { data?: Partial<Tasks> } | null)?.data;
  return data ? { incomplete: data.incomplete ?? [], completedRecent: data.completedRecent ?? [] } : null;
};

/** The work issued to an outsource worker. */
const PAPERS = "/api/worker/outsource-issues";
export const useOutsourceTasks = () => useWorkerAnswer(PAPERS, read);

const NO_PAPERS = "no-outsource-papers";
/** The server said today that this worker gets none, and the task page has not shown any since. */
export const noPapersToday = (): boolean => workerCopy(NO_PAPERS) === todayYmdMY() && workerCopy(PAPERS) === null;
export const rememberNoPapers = (): void => saveWorkerCopy(signedInWorker(), NO_PAPERS, todayYmdMY());
