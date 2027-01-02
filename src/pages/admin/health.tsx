// The old address of System Health. The figures are in IT Support now: this only says so, for
// bookmarks and links in old emails. GET /api/admin/health/* stays, the daily check reads it.
import { Link } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { SYSTEM_HEALTH_URL } from "@/lib/it-support-link";

export default function SystemHealthMoved() {
  return (
    <div className="space-y-6">
      <PageHeader title="System Health has moved" />
      <Card>
        <CardContent className="space-y-4 p-5 text-sm text-[#1F1D1B]">
          <p>Speed, errors, backups and failed emails of every system are now in one place: IT Support.</p>
          <a
            href={SYSTEM_HEALTH_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-10 items-center gap-2 rounded-md bg-[#6B5C32] px-4 font-medium text-white hover:bg-[#5A4D2A]"
          >
            Open System Health in IT Support <ExternalLink className="h-4 w-4" aria-hidden />
          </a>
          <p className="text-[#5A5550]">
            Looking for who changed what, or who signed in? See{" "}
            <Link to="/admin/change-history" className="text-[#6B5C32] underline">Change History</Link>.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
