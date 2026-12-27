// The computer dashboard's own views on the phone (owner 2026-10-17: "手机版本你也可以调整"): the same components, so a
// figure on the phone is the figure on the computer. Service and OCR are the phone dashboard's views
// (HomeDashboard.tsx); PeopleTab is Employees > Overview. They sit on a light surface because their colours are the
// computer palette. Sub-tabs keep the same ?sub= keys as the computer.
import type { ReactNode } from "react";
import { EmployeesDashboard } from "../../../../dashboards/EmployeesDashboard";
import { ServiceView } from "../../../../dashboards/ServiceView";
import { OcrView } from "../../../../dashboards/OcrView";
import type { Period, ServiceSub } from "../../../../dashboards/dashboard-shared-lib";
import { useDashboardSub } from "../hooks";
import { MSubPills } from "../primitives";

type DashboardTabProps = { period: Period; setPeriod: (p: Period) => void };

function Surface({ children }: { children: ReactNode }) {
  return (
    <div
      // The desktop views style cards through [data-slot=card]; give them the
      // same look the desktop shell gives them, at phone padding.
      // p.truncate: tile labels and sub-lines wrap on the phone instead of
      // being cut ("Average per working…", "Closed within 3 d…").
      className="space-y-4 [--card-pad:1rem] [&_p.truncate]:whitespace-normal [&_p.truncate]:overflow-visible [&_[data-slot=card]]:rounded-xl [&_[data-slot=card]]:shadow-[0_1px_3px_rgba(0,0,0,0.08)] [&_[data-slot=card]_h3]:text-sm [&_[data-slot=card]_h3]:font-bold"
      style={{ padding: "12px 12px 28px", backgroundColor: "#F0ECE9", color: "#1F1D1B", minHeight: "60vh" }}
    >
      {children}
    </div>
  );
}

export function PeopleTab({ period }: { period: Period }) {
  return <Surface><EmployeesDashboard period={period} /></Surface>;
}

export function ServiceTab({ period, setPeriod }: DashboardTabProps) {
  const { sub, setSub, subs } = useDashboardSub("service");
  return (
    <>
      <MSubPills subs={subs} active={sub} onChange={setSub} />
      <Surface><ServiceView period={period} sub={sub as ServiceSub} onPeriodChange={setPeriod} /></Surface>
    </>
  );
}

export function OcrTab({ period }: DashboardTabProps) {
  return <Surface><OcrView period={period} /></Surface>;
}
