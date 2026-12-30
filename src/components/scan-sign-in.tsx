// The sign-in card and the "Signed in as" line of the scanned warehouse pages.
import { LANG_LABELS, useLangState, useT, type WorkerLang } from "@/lib/worker-i18n";

export function SignedInBar({ name, onChangeUser }: { name: string; onChangeUser: () => void }) {
  const t = useT();
  return (
    <div className="flex items-center justify-between gap-2 px-1 text-sm">
      <span className="min-w-0 break-words text-[#1F1D1B]">
        {t("rack.signedInAs")}{" "}
        <span className="font-bold">{name}</span>
      </span>
      <button
        type="button"
        onClick={onChangeUser}
        className="shrink-0 py-2 font-semibold text-[#6B5C32] underline"
      >
        {t("rack.changeUser")}
      </button>
    </div>
  );
}

/** `title` and `body` are already in the reader's language (the page's own words). */
export function SignInCard({
  title,
  body,
  onSignIn,
}: {
  title: string;
  body: string;
  onSignIn: (page: "/worker/login" | "/login") => void;
}) {
  const t = useT();
  const [lang, setLang] = useLangState();
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm border border-[#E8D3A1] space-y-3">
      <div className="flex flex-wrap gap-2">
        {(Object.keys(LANG_LABELS) as WorkerLang[]).map((code) => (
          <button
            key={code}
            type="button"
            onClick={() => setLang(code)}
            className={`rounded-full border px-3 py-1.5 text-sm ${
              code === lang
                ? "border-[#6B5C32] bg-[#6B5C32] text-white"
                : "border-[#E6E0D9] text-gray-600"
            }`}
          >
            {LANG_LABELS[code]}
          </button>
        ))}
      </div>
      <p className="text-lg font-bold text-[#1F1D1B]">{title}</p>
      <p className="text-sm text-[#1F1D1B]">{body}</p>
      <button
        type="button"
        onClick={() => onSignIn("/worker/login")}
        className="w-full rounded-xl bg-[#6B5C32] active:bg-[#5a4d2a] text-white py-4 text-lg font-bold shadow-sm"
      >
        {t("rack.signInButton")}
      </button>
      <button
        type="button"
        onClick={() => onSignIn("/login")}
        className="w-full py-2 text-sm font-semibold text-[#6B5C32] underline"
      >
        {t("rack.officeSignIn")}
      </button>
    </div>
  );
}
