// Request account removal, on the worker's own Me screen. Sends a request to IT only.
import { useEffect, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import { SheetButton, TaskSheet } from "@/components/ui/task-sheet";
import { workerFetch } from "@/layouts/WorkerLayout";
import { useT } from "@/lib/worker-i18n";

type Answer = { success?: boolean; data?: { sentAt: string | null } };

export function WorkerAccountRemoval() {
  const t = useT();
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // A failed read leaves the button: the server checks again before filing.
    workerFetch("/api/worker/account-removal")
      .then((res) => res.json() as Promise<Answer>)
      .then((json) => setSentAt(json.data?.sentAt ?? null))
      .catch(() => undefined);
  }, []);

  async function send() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await workerFetch("/api/worker/account-removal", { method: "POST" });
      const json = (await res.json()) as Answer;
      if (res.ok && json.data?.sentAt) setSentAt(json.data.sentAt);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    if (busy) return;
    setAsking(false);
    setFailed(false);
  };

  return (
    <>
      {sentAt ? (
        <p role="status" className="bg-white rounded-xl p-4 border border-[#D8D2CC] text-sm">
          {t("me.removal.sent")} {new Date(sentAt).toLocaleDateString("en-GB")}. {t("me.removal.contact")}
        </p>
      ) : (
        <button type="button" onClick={() => setAsking(true)} className="w-full h-12 text-sm text-[#6B655C] underline">
          {t("me.removal.title")}
        </button>
      )}
      {asking && !sentAt && (
        <TaskSheet title={t("me.removal.title")} lead={t("me.removal.to")} icon={<Trash2 className="h-7 w-7" />} tone="danger" onClose={close}>
          <div className="mt-4 space-y-2 rounded-2xl bg-[#F0ECE9] p-4 text-sm leading-relaxed text-[#4D4842]">
            <p>{t("me.removal.removes")}</p>
            <p>{t("me.removal.keep")}</p>
          </div>
          {failed && <p role="alert" className="mt-3 text-sm text-[#9A3A2D]">{t("me.removal.failed")}</p>}
          <div className="mt-6 space-y-1">
            <SheetButton look="danger" onClick={() => void send()} disabled={busy}>
              {t("me.removal.send")}
            </SheetButton>
            <SheetButton look="quiet" onClick={close} disabled={busy}>
              {t("me.removal.cancel")}
            </SheetButton>
          </div>
        </TaskSheet>
      )}
      {asking && sentAt && (
        <TaskSheet title={t("me.removal.sentTitle")} lead={t("me.removal.contact")} icon={<Check className="h-7 w-7" />} tone="success" onClose={close}>
          <SheetButton className="mt-6" onClick={close}>{t("me.removal.done")}</SheetButton>
        </TaskSheet>
      )}
    </>
  );
}
