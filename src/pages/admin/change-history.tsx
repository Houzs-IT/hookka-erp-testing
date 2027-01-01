// Change History (Super Admin): who changed what in the whole company, and who signed in. It was a
// part of System Health until that page moved to IT Support; the hub gets counts only, never names.
// Read-only: GET /api/admin/health/audit-feed and /security-events.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { FilterChips } from "@/components/ui/filter-chips";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useCachedJson } from "@/lib/cached-fetch";
import { inWords } from "@/lib/change-words";
import { formatTimestampMY } from "@/lib/utils";

const RANGES = [["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"]] as const;
type Range = (typeof RANGES)[number][0];
const FEW = 100;
const MANY = 500;

type Change = { id: string; actorUserId: string | null; actorUserName: string | null; actorRole: string | null; resource: string; resourceId: string; action: string; source: string; ipAddress?: string | null; ts: string };
type Count = { n: number };
type Feed = { data: Change[]; summary: { byAction: ({ action: string } & Count)[]; byResource: ({ resource: string } & Count)[] }; unavailable?: boolean };
type SignIns = {
  data: {
    recentEvents: Change[];
    failedLoginsByActor: ({ actor: string } & Count)[];
    failedLoginsByIp: ({ ip: string } & Count)[];
    passwordResetsByEmail: ({ userId: string } & Count)[];
    summary: { totalLogins: number; totalFailures: number; totalResets: number; totalRoleChanges: number };
  };
  unavailable?: boolean;
};

/** From this many on, one person or one network is worth a question. */
const MANY_FAILED = 5;

const ACTIONS: Record<string, string> = {
  create: "Created", update: "Changed", delete: "Deleted", void: "Voided", cancel: "Cancelled", confirm: "Confirmed", approve: "Approved",
  reject: "Rejected", submit: "Submitted", post: "Posted", unpost: "Unposted", restore: "Restored", reopen: "Re-opened", complete: "Completed",
  login: "Signed in", logout: "Signed out", "login.fail": "Sign-in failed",
  "connect.login.ok": "Signed in to Houzs Connect", "connect.login.fail": "Sign-in failed",
  "totp.login-verify": "Gave the second sign-in code", "totp.login-verify.fail": "Sign-in failed",
  "password-change": "Changed the password", "password-reset-request": "Asked for a new password",
  "password-reset-complete": "Set a new password", "revoke-session": "Signed out one device", "revoke-other-sessions": "Signed out the other devices",
};
const PLACES: Record<string, string> = { auth: "Sign-in", "auth-totp": "Second sign-in code", "connect-login": "Houzs Connect sign-in", "bom-templates": "BOM templates", bom: "BOM", grn: "Goods received notes", "rd-projects": "R&D projects" };
const FROM: Record<string, string> = { ui: "The app", cron: "By itself", system: "By itself", "ai-connector": "AI connector" };
const actionWords = (action: string): string => ACTIONS[action] ?? inWords(action);
const placeWords = (resource: string): string => PLACES[resource] ?? inWords(resource);
const isFailed = (action: string): boolean => actionWords(action) === "Sign-in failed";
const who = (c: Change): string => c.actorUserName || c.actorUserId || (c.source === "cron" || c.source === "system" ? "System" : "Not known");

function NotRead({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-[#5A5550]">
      The history could not be read just now.
      <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button>
    </div>
  );
}

function Waiting() {
  return <div aria-label="Loading" className="space-y-3">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} height={16} />)}</div>;
}

function Changes({ rows, withNetwork }: { rows: Change[]; withNetwork?: boolean }) {
  const last = withNetwork ? "Network address" : "Record";
  return (
    <>
      <ul className="divide-y divide-[#F5F2EE] md:hidden">
        {rows.map((r) => (
          <li key={r.id} className="py-2.5 text-sm">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 break-words font-medium text-[#1F1D1B]">{who(r)}</span>
              <span className="shrink-0 text-xs text-[#5A5550]">{formatTimestampMY(r.ts)}</span>
            </div>
            <div className={isFailed(r.action) ? "text-[#9A3A2D]" : "text-[#1F1D1B]"}>{actionWords(r.action)} · {placeWords(r.resource)}</div>
            <div className="break-all text-xs text-[#5A5550]">{(withNetwork ? r.ipAddress : r.resourceId) || "—"}</div>
          </li>
        ))}
      </ul>
      <div className="overflow-x-auto max-md:hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[#E2DDD8] text-left text-xs text-[#5A5550]">
              {["When", "Who", "What", "Where", last, "From"].map((h) => <th key={h} className="py-2 pr-4 font-medium">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-[#F5F2EE] align-top">
                <td className="whitespace-nowrap py-2 pr-4 text-[#5A5550]">{formatTimestampMY(r.ts, { withYear: true })}</td>
                <td className="py-2 pr-4 text-[#1F1D1B]">
                  {who(r)}
                  {r.actorRole && <div className="text-xs text-[#5A5550]">{inWords(r.actorRole)}</div>}
                </td>
                <td className={`py-2 pr-4 ${isFailed(r.action) ? "font-medium text-[#9A3A2D]" : "text-[#1F1D1B]"}`}>{actionWords(r.action)}</td>
                <td className="py-2 pr-4 text-[#1F1D1B]">{placeWords(r.resource)}</td>
                <td className="max-w-[220px] break-all py-2 pr-4 text-xs text-[#5A5550]">{(withNetwork ? r.ipAddress : r.resourceId) || "—"}</td>
                <td className="py-2 text-[#5A5550]">{FROM[r.source] ?? inWords(r.source || "—")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ChangesTab({ range }: { range: Range }) {
  const [action, setAction] = useState("");
  const [resource, setResource] = useState("");
  const [limit, setLimit] = useState(FEW);
  const ask = new URLSearchParams({ range, limit: String(limit), ...(action ? { action } : {}), ...(resource ? { resource } : {}) });
  const { data, error, refresh } = useCachedJson<Feed>(`/api/admin/health/audit-feed?${ask}`, 60);
  const pick = (key: string, label: string, n: number, onPick: () => void) => (
    <button key={key} type="button" onClick={onPick} className="min-h-8 rounded-md bg-[#F5F2EE] px-2.5 py-1 text-xs text-[#1F1D1B] hover:bg-[#E2DDD8]">
      {label} <span className="text-[#5A5550]">{n}</span>
    </button>
  );
  if (error || data?.unavailable) return <NotRead onRetry={refresh} />;
  if (!data) return <Waiting />;
  return (
    <div className="space-y-4">
      <FilterChips
        chips={[
          action && { key: "action", label: `What: ${actionWords(action)}`, onRemove: () => setAction("") },
          resource && { key: "resource", label: `Where: ${placeWords(resource)}`, onRemove: () => setResource("") },
        ]}
        onClearAll={() => { setAction(""); setResource(""); }}
      />
      {data.data.length === 0 ? (
        <p className="text-sm text-[#5A5550]">No changes in this time.</p>
      ) : (
        <>
          {!action && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#5A5550]">What was done most:</span>
              {data.summary.byAction.map((s) => pick(s.action, actionWords(s.action), s.n, () => setAction(s.action)))}
            </div>
          )}
          {!resource && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#5A5550]">Where:</span>
              {data.summary.byResource.map((s) => pick(s.resource, placeWords(s.resource), s.n, () => setResource(s.resource)))}
            </div>
          )}
          <Changes rows={data.data} />
          {data.data.length >= limit && (
            <div className="flex flex-wrap items-center gap-3 text-sm text-[#5A5550]">
              The newest {limit} changes are shown.
              {limit < MANY
                ? <Button size="sm" variant="outline" onClick={() => setLimit(MANY)}>Show up to 500</Button>
                : "Choose a shorter time, or press a word above, to see others."}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CountList({ title, rows, none }: { title: string; rows: { key: string; n: number }[]; none: string }) {
  return (
    <section>
      <h3 className="mb-1 text-sm font-semibold text-[#1F1D1B]">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-[#5A5550]">{none}</p>
      ) : (
        <ul className="text-sm">
          {rows.map((r) => (
            <li key={r.key} className={`flex justify-between gap-3 border-b border-[#F5F2EE] py-1.5 ${r.n >= MANY_FAILED ? "font-semibold text-[#9A3A2D]" : "text-[#1F1D1B]"}`}>
              <span className="min-w-0 break-all">{r.key}</span>
              <span className="shrink-0">{r.n}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SignInsTab({ range }: { range: Range }) {
  const { data, error, refresh } = useCachedJson<SignIns>(`/api/admin/health/security-events?range=${range}`, 60);
  if (error || data?.unavailable) return <NotRead onRetry={refresh} />;
  if (!data) return <Waiting />;
  const d = data.data;
  const totals: [string, number][] = [
    ["Signed in", d.summary.totalLogins], ["Sign-in failed", d.summary.totalFailures],
    ["Asked for a new password", d.summary.totalResets], ["Role changed", d.summary.totalRoleChanges],
  ];
  return (
    <div className="space-y-6">
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {totals.map(([label, n]) => (
          <div key={label} className="rounded-md border border-[#E2DDD8] p-3">
            <dt className="text-xs text-[#5A5550]">{label}</dt>
            <dd className="text-xl font-semibold text-[#1F1D1B]">{n.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-6 md:grid-cols-3">
        <CountList title="Failed sign-ins by account" rows={d.failedLoginsByActor.map((r) => ({ key: r.actor, n: r.n }))} none="None in this time." />
        <CountList title="Failed sign-ins by network address" rows={d.failedLoginsByIp.map((r) => ({ key: r.ip === "(no ip)" ? "Not known" : r.ip, n: r.n }))} none="None in this time." />
        <CountList title="New password asked for, by account" rows={d.passwordResetsByEmail.map((r) => ({ key: r.userId, n: r.n }))} none="Nobody asked in this time." />
      </div>
      <section>
        <h3 className="mb-1 text-sm font-semibold text-[#1F1D1B]">The newest 50</h3>
        {d.recentEvents.length === 0 ? <p className="text-sm text-[#5A5550]">Nothing in this time.</p> : <Changes rows={d.recentEvents} withNetwork />}
      </section>
    </div>
  );
}

const TABS = [["changes", "Changes"], ["sign-ins", "Sign-ins and accounts"]] as const;

export default function ChangeHistoryPage() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("changes");
  const [range, setRange] = useState<Range>("24h");
  return (
    <div className="space-y-4">
      <PageHeader title="Change History" subtitle="Who changed what in the whole company, and who signed in. Malaysia time. The history of one record is on that record's own page." />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="List" className="flex flex-wrap gap-1">
          {TABS.map(([key, label]) => (
            <Button key={key} size="sm" variant={tab === key ? "primary" : "outline"} aria-pressed={tab === key} className="max-md:h-10" onClick={() => setTab(key)}>{label}</Button>
          ))}
        </div>
        <div role="group" aria-label="Time" className="flex flex-wrap gap-1">
          {RANGES.map(([key, label]) => (
            <Button key={key} size="sm" variant={range === key ? "primary" : "ghost"} aria-pressed={range === key} className="max-md:h-10" onClick={() => setRange(key)}>{label}</Button>
          ))}
        </div>
      </div>
      <Card>
        <CardContent className="p-4">{tab === "changes" ? <ChangesTab range={range} /> : <SignInsTab range={range} />}</CardContent>
      </Card>
    </div>
  );
}
