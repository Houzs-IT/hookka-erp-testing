import type { OutsourceIssue } from "@/api/lib/outsource-issue";
import { useWorkerAnswer } from "./use-worker-answer";

type Tasks = { incomplete: OutsourceIssue[]; completedRecent: OutsourceIssue[] };

const read = (answer: unknown): Tasks | null => {
  const data = (answer as { data?: Partial<Tasks> } | null)?.data;
  return data ? { incomplete: data.incomplete ?? [], completedRecent: data.completedRecent ?? [] } : null;
};

/** The work issued to an outsource worker. */
export const useOutsourceTasks = () => useWorkerAnswer("/api/worker/outsource-issues", read);
