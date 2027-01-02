// The report actions under a notice on a worker's phone, in their language.
import { ReportContent } from "@/components/report-content";
import { workerFetch } from "@/layouts/WorkerLayout";
import { useT } from "@/lib/worker-i18n";
import type { ReportRequest } from "@/lib/content-report";

const send = (body: ReportRequest) =>
  workerFetch("/api/worker/content-reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

export function ReportAnnouncement({ id }: { id: string }) {
  const t = useT();
  return (
    <ReportContent
      kind="announcement"
      target={id}
      personToo
      send={send}
      words={{
        message: t("report.message"),
        person: t("report.person"),
        to: t("report.to"),
        reasons: { rude: t("report.rude"), sexual: t("report.sexual"), spam: t("report.spam"), other: t("report.other") },
        note: t("report.note"),
        send: t("report.send"),
        cancel: t("common.cancel"),
        thanks: t("report.thanks"),
        failed: t("report.failed"),
      }}
    />
  );
}
