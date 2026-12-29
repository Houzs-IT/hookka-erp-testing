import { useEffect, useState, type JSX } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, PackageOpen } from "lucide-react";
import { useT } from "@/lib/worker-i18n";
import { summarizeTasks } from "@/lib/outsource-issue-format";
import { noPapersToday, rememberNoPapers, useOutsourceTasks } from "./use-outsource-tasks";

/** Most workers never get outsource papers: once the server has said so, Home does not ask again that day. */
export function OutsourceTaskTile(): JSX.Element | null {
  const [none] = useState(noPapersToday);
  return none ? null : <TaskTile />;
}

function TaskTile(): JSX.Element | null {
  const t = useT();
  const { data, gone } = useOutsourceTasks();
  useEffect(() => {
    if (gone) rememberNoPapers();
  }, [gone]);
  if (!data) return null;
  return (
    <Link
      to="/worker/tasks"
      className="flex min-h-[64px] w-full items-center gap-3 rounded-xl border-2 border-[#6B5C32] bg-white px-4 py-3 text-[#6B5C32] transition-colors hover:bg-[#FAF7F0]"
    >
      <PackageOpen className="h-6 w-6 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block font-bold">{t("tasks.title")}</span>
        <span className="block text-sm text-[#5A5550]">{summarizeTasks(t, data.incomplete)}</span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0" aria-hidden />
    </Link>
  );
}
