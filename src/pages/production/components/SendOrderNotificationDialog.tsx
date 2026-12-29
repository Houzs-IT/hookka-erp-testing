// "Send Notification" dialog for the Production Overview (HK-0025).
//
// Overview -> tick order(s) -> Send Notification -> pick priority -> pick
// individuals / departments / everyone -> Send. The ticked orders become ONE
// announcement (one push) via POST /api/announcements (so targeting, the worker-phone feed,
// Web Push and read-receipts are the existing announcement machinery); the
// notice text is built by src/lib/order-notification.ts.
import { serverWords } from "@/lib/humanize-error";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  ORDER_PRIORITIES,
  ORDER_PRIORITY_LABEL,
  MAX_NOTICE_ORDERS,
  type OrderPriority,
} from "@/lib/order-notification";
import type { ProductionOrder } from "../types";
import { isOverduePO } from "../utils";
import { usePostingRules } from "@/lib/use-posting-rules";

type Dept = { code: string; name: string };
type Person = { id: string; name: string; empNo: string; departmentCode: string };
type ErpUser = { id: string; name: string; email: string };
// USERS (HK-0154): ERP accounts without the worker portal; they get a bell
// notification (ERP desktop + mobile), not the worker-phone push.
type Audience = "ALL" | "DEPTS" | "WORKERS" | "USERS";

const MAX_ORDERS = MAX_NOTICE_ORDERS;

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Mounted only while open (the caller renders it conditionally), so every
// open starts from fresh defaults.
export function SendOrderNotificationDialog({
  orders,
  onClose,
  onSent,
}: {
  orders: ProductionOrder[];
  onClose: () => void;
  onSent: (count: number) => void;
}) {
  // Overdue orders default to OVERDUE, the rest to URGENT.
  const [priority, setPriority] = useState<OrderPriority>(() => {
    const t = localToday();
    return orders.length > 0 && orders.every((o) => isOverduePO(o, t)) ? "OVERDUE" : "URGENT";
  });
  const [audience, setAudience] = useState<Audience>("DEPTS");
  const [depts, setDepts] = useState<Dept[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [selDepts, setSelDepts] = useState<Set<string>>(new Set());
  const [selPeople, setSelPeople] = useState<Set<string>>(new Set());
  const [users, setUsers] = useState<ErpUser[]>([]);
  const [selUsers, setSelUsers] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const agreedToRules = usePostingRules();
  const [error, setError] = useState<string | null>(null);

  // Load once on open. HK-0170: this used to re-run on depts.length, so setting the
  // departments cancelled the same load before workers / ERP users were set.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [d, w, u] = await Promise.all([
          fetch("/api/departments"),
          fetch("/api/workers"),
          fetch("/api/announcements/erp-users"),
        ]);
        if (d.ok) {
          const j = (await d.json()) as { data?: Dept[] };
          if (alive && Array.isArray(j.data)) setDepts(j.data.map((x) => ({ code: x.code, name: x.name })));
        }
        if (w.ok) {
          const j = (await w.json()) as { data?: Array<Person & { status?: string }> };
          if (alive && Array.isArray(j.data)) {
            setPeople(
              j.data
                .filter((x) => (x.status ?? "ACTIVE") === "ACTIVE")
                .map((x) => ({ id: x.id, name: x.name, empNo: x.empNo, departmentCode: x.departmentCode })),
            );
          }
        }
        if (u.ok) {
          const j = (await u.json()) as { data?: ErpUser[] };
          if (alive && Array.isArray(j.data)) setUsers(j.data);
        }
      } catch {
        /* pickers stay empty; "Everyone" still works */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const shownPeople = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q
      ? people.filter((p) => p.name.toLowerCase().includes(q) || p.empNo.toLowerCase().includes(q))
      : people;
  }, [people, search]);
  const shownUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q
      ? users.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      : users;
  }, [users, search]);

  const flip = (set: Set<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };
  const tooMany = orders.length > MAX_ORDERS;
  const noRecipient =
    (audience === "DEPTS" && selDepts.size === 0) ||
    (audience === "WORKERS" && selPeople.size === 0) ||
    (audience === "USERS" && selUsers.size === 0);

  async function send() {
    if (!(await agreedToRules())) return;
    setBusy(true);
    setError(null);
    try {
      // ONE request = one announcement listing every order = one push. The
      // server looks the orders up and builds the text.
      const res = await fetch("/api/announcements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          priority,
          orderIds: orders.map((o) => o.id),
          note,
          targetDeptCodes: audience === "DEPTS" ? [...selDepts] : [],
          targetWorkerIds: audience === "WORKERS" ? [...selPeople] : [],
          targetUserIds: audience === "USERS" ? [...selUsers] : [],
        }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        setError(serverWords(j.error, res.status));
        return;
      }
      onSent(orders.length);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3">
      <div className="max-h-[90vh] w-[520px] max-w-full overflow-y-auto rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg">
        <h3 className="mb-1 text-[14px] font-semibold text-[#3A2E22]">Send Notification</h3>
        <p className="mb-3 text-[12px] text-[#6B5E50]">
          {orders.length === 1
            ? `Order ${orders[0].poNo}`
            : `${orders.length} orders - one notification listing them all`}
          . Workers get it on their phone and must acknowledge it. ERP users get it in their
          notification bell.
        </p>

        <label className="mb-1 block text-[12px] font-semibold text-[#3A2E22]">Priority</label>
        <select
          value={priority}
          onChange={(e) => setPriority(e.target.value as OrderPriority)}
          className="mb-3 h-8 w-full rounded border border-[#D4CFC7] bg-white px-2 text-[12px]"
        >
          {ORDER_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {ORDER_PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>

        <label className="mb-1 block text-[12px] font-semibold text-[#3A2E22]">Send to</label>
        <div className="mb-2 flex gap-3 text-[12px]">
          {(
            [
              ["DEPTS", "Departments"],
              ["WORKERS", "Individual workers"],
              ["ALL", "All workers"],
              ["USERS", "ERP users"],
            ] as const
          ).map(([v, label]) => (
            <label key={v} className="flex items-center gap-1">
              <input type="radio" name="hk25-audience" checked={audience === v}
                onChange={() => {
                  setAudience(v);
                  setSearch("");
                }}
              />
              {label}
            </label>
          ))}
        </div>

        {audience === "DEPTS" && (
          <div className="mb-3 grid grid-cols-2 gap-1 text-[12px]">
            {depts.map((d) => (
              <label key={d.code} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={selDepts.has(d.code)}
                  onChange={() => setSelDepts((s) => flip(s, d.code))}
                />
                {d.name}
              </label>
            ))}
          </div>
        )}
        {audience === "WORKERS" && (
          <div className="mb-3">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or employee no."
              className="mb-1 h-8 w-full rounded border border-[#D4CFC7] px-2 text-[12px]"
            />
            <div className="max-h-40 overflow-y-auto rounded border border-[#E6E0D9] p-1 text-[12px]">
              {shownPeople.map((p) => (
                <label key={p.id} className="flex items-center gap-1 py-0.5">
                  <input
                    type="checkbox"
                    checked={selPeople.has(p.id)}
                    onChange={() => setSelPeople((s) => flip(s, p.id))}
                  />
                  {p.name} <span className="text-[#9A918A]">{p.empNo}</span>
                </label>
              ))}
            </div>
            <div className="mt-1 text-[11px] text-[#8A7F73]">{selPeople.size} selected</div>
          </div>
        )}
        {audience === "USERS" && (
          <div className="mb-3">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or email"
              className="mb-1 h-8 w-full rounded border border-[#D4CFC7] px-2 text-[12px]"
            />
            <div className="max-h-40 overflow-y-auto rounded border border-[#E6E0D9] p-1 text-[12px]">
              {shownUsers.map((u) => (
                <label key={u.id} className="flex items-center gap-1 py-0.5">
                  <input
                    type="checkbox"
                    checked={selUsers.has(u.id)}
                    onChange={() => setSelUsers((s) => flip(s, u.id))}
                  />
                  {u.name} <span className="text-[#9A918A]">{u.email}</span>
                </label>
              ))}
            </div>
            <div className="mt-1 text-[11px] text-[#8A7F73]">{selUsers.size} selected</div>
          </div>
        )}

        <label className="mb-1 block text-[12px] font-semibold text-[#3A2E22]">Message (optional)</label>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          maxLength={300}
          placeholder="A short note added under the order details"
          className="mb-3 w-full rounded border border-[#D4CFC7] px-2 py-1 text-[12px]"
        />

        {tooMany && (
          <p className="mb-2 text-[12px] text-red-700">
            Select at most {MAX_ORDERS} orders per notification ({orders.length} selected).
          </p>
        )}
        {error && <p className="mb-2 text-[12px] text-red-700">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={send} disabled={busy || noRecipient || tooMany || orders.length === 0}>
            {busy ? "Sending..." : "Send"}
          </Button>
        </div>
      </div>
    </div>
  );
}
