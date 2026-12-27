// Request account removal, on the worker's own Me screen. Sends a request to IT only.
import { useEffect, useState } from "react";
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

  if (sentAt) {
    return (
      <p role="status" className="bg-white rounded-xl p-4 border border-[#D8D2CC] text-sm">
        {t("me.removal.sent")} {new Date(sentAt).toLocaleDateString("en-GB")}
      </p>
    );
  }
  if (!asking) {
    return (
      <button type="button" onClick={() => setAsking(true)} className="w-full h-12 text-sm text-[#8A8680] underline">
        {t("me.removal.title")}
      </button>
    );
  }
  return (
    <div className="bg-white rounded-xl p-4 border border-[#D8D2CC] space-y-2 text-sm">
      <p className="font-semibold">{t("me.removal.title")}</p>
      <p>{t("me.removal.to")}</p>
      <p>{t("me.removal.signin")}</p>
      <p>{t("me.removal.keep")}</p>
      <p>{t("me.removal.job")}</p>
      {failed && <p role="alert" className="text-[#9A3A2D]">{t("me.removal.failed")}</p>}
      <button type="button" onClick={() => void send()} disabled={busy} className="w-full h-12 rounded-lg bg-[#6B5C32] text-white font-semibold disabled:opacity-50">
        {t("me.removal.send")}
      </button>
      <button type="button" onClick={() => setAsking(false)} disabled={busy} className="w-full h-11 rounded-lg border border-[#D8D2CC] font-semibold">
        {t("me.removal.cancel")}
      </button>
    </div>
  );
}
