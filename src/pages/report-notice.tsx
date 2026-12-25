// /reports/daily?kind=&date= — where a report notice lands. Opens the report
// page itself; if this account may not see it, says so in plain words instead.
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

const KINDS = ["brief", "schedule", "overdue", "efficiency"];

export default function ReportNoticePage() {
  const [params] = useSearchParams();
  const kind = params.get("kind") ?? "";
  const date = params.get("date") ?? "";
  const known = KINDS.includes(kind) && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!known) return;
    const url = `/api/reports/${kind}?date=${date}`;
    let gone = false;
    (async () => {
      try {
        const r = await fetch(url);
        if (gone) return;
        if (r.ok) window.location.replace(url);
        else if (r.status === 403) setProblem("Your account cannot open this report. Ask your administrator for access.");
        else setProblem("The report could not be opened. Go back and try again in a minute.");
      } catch {
        if (!gone) setProblem("No internet connection. Check it, then open the notice again.");
      }
    })();
    return () => {
      gone = true;
    };
  }, [known, kind, date]);

  const message = known ? problem : "This report link is not complete. Open it again from your notifications.";
  return (
    <div className="space-y-3 p-4">
      <p className="text-sm text-[#1F1D1B]">{message ?? "Opening the report…"}</p>
      <Link to="/notifications" className="text-sm font-semibold text-[#6B5C32] underline">
        Back to notifications
      </Link>
    </div>
  );
}
