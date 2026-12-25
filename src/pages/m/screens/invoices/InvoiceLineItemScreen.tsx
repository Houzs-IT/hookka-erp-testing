// ===========================================================================
// InvoiceLineItemScreen — /m/invoices/:id/item/:itemId (owner 2026-12-04: "use
// the invoices' own design — cards, typography"). Same data as the shared
// LineItemDetailScreen (the invoice detail's cached document + the config's
// lineItems mapper, per-line Files via /api/files), restyled with the Invoice
// Detail pieces: glass header, SectionCard / CardHead / InfoRow, T.* typography.
// No floating bottom bar (it sat on top of the floating nav): "View stock" is
// an inline button at the end of the page.
// ===========================================================================
import { useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { FileText } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { MobileHeader } from "../../components";
import { M } from "../../theme";
import { type LineItemVM, type ModuleConfig } from "../../config/types";
import { refreshOne } from "../../config/mutate";
import { T } from "../delivery/ui-tokens";
import { DetailColumn } from "../procurement/parts";
import { CardHead, InfoRow, MoreButton, SectionCard, StatusTag } from "./detail-parts";
import { useBack } from "../../lib/use-back";
import { humanizeError } from "@/lib/humanize-error";

const categoryOf = (code?: string) => (!code ? "Component" : /^RM/i.test(code) ? "Raw material" : /^FG/i.test(code) ? "Finished good" : "Component");

function fieldsOf(item: LineItemVM): { k: string; v: string }[] {
  const out: { k: string; v: string }[] = [];
  if (item.subLine) out.push({ k: "Item code", v: item.subLine });
  out.push({ k: "Description", v: item.title });
  if (item.meta1) out.push({ k: item.meta1.label || "Quantity", v: String(item.meta1.value ?? "") });
  if (item.meta2) out.push({ k: item.meta2.label || "Amount", v: String(item.meta2.value ?? "") });
  if (item.specs?.length) for (const sp of item.specs) out.push({ k: sp.label, v: String(sp.value ?? "") });
  else out.push({ k: "Category", v: categoryOf(item.subLine) });
  if (item.chips?.length) out.push({ k: "Customization", v: item.chips.map((c) => c.text).join(", ") });
  return out;
}

const Note = ({ text }: { text: string }) => (
  <div style={{ padding: "48px 20px", textAlign: "center", color: M.ink, fontSize: 13.5 }}>{text}</div>
);

export default function InvoiceLineItemScreen({ config }: { config: ModuleConfig }) {
  const navigate = useNavigate();
  const goBack = useBack();
  const { id = "", itemId = "" } = useParams();
  const detail = config.detail;
  const { data, loading, failure } = useCachedJson<unknown>(id && detail ? detail.url(id) : null);
  const doc = useMemo(() => (data && detail ? detail.selectDoc(data, id) : null), [data, detail, id]);
  const eff = useMemo(() => (doc && detail ? (detail.resolve?.(doc, id) ?? detail) : detail), [doc, detail, id]);
  const items = useMemo(() => (doc && eff?.lineItems ? eff.lineItems(doc) : []), [doc, eff]);
  const item = items.find((it) => it.id === itemId) ?? null;
  const code = doc && eff ? eff.code(doc) : "";
  const parentTitle = doc && eff ? eff.title(doc) : "";

  const lineAtt = eff?.lineAttachmentsResource && id && itemId ? eff.lineAttachmentsResource(id, itemId) : null;
  const filesUrl = lineAtt ? `/api/files?resourceType=${encodeURIComponent(lineAtt.type)}&resourceId=${encodeURIComponent(lineAtt.id)}` : null;
  const { data: filesData } = useCachedJson<{ data?: { id: string; filename: string; sizeBytes?: number; uploadedAt?: string }[] }>(filesUrl);
  const files = filesData?.data ?? [];
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);

  const upload = async (f: File) => {
    if (!lineAtt) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", f);
      fd.append("resourceType", lineAtt.type);
      fd.append("resourceId", lineAtt.id);
      const resp = await fetch("/api/files", { method: "POST", body: fd, credentials: "include" });
      const json = (await resp.json()) as { success?: boolean; error?: string };
      if (!resp.ok || !json.success) window.alert(json.error || `Upload failed — ${humanizeError({ status: resp.status })}`);
      else if (filesUrl) refreshOne(filesUrl);
    } catch (err) {
      window.alert((err as Error).message || "Upload failed");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const toParent = () => navigate(`/m/${config.slug}/${encodeURIComponent(id)}`);
  const fields = item ? fieldsOf(item) : [];

  return (
    <>
      <MobileHeader title="Line item" onBack={() => goBack()} glass />
      <DetailColumn>
        {loading && !doc ? (
          <Note text="Loading…" />
        ) : !doc && failure ? (
          <Note text={`Couldn’t load this line — ${failure.message} Pull to refresh or use the desktop app.`} />
        ) : !item ? (
          <Note text="Line item not found." />
        ) : (
          <>
            {/* Header (as the invoice header: tag, then the name) */}
            <section aria-label="Line item header" style={{ padding: "0 2px" }}>
              <StatusTag tone="neutral" label={categoryOf(item.subLine)} size="md" />
              <h1
                style={{
                  margin: "10px 0 0", fontSize: "var(--m-type-section-heading-size)", lineHeight: "var(--m-type-section-heading-line-height)", fontWeight: 700,
                  letterSpacing: "var(--m-type-section-heading-tracking)", color: M.raisin, wordBreak: "break-word",
                }}
              >
                {item.title}
              </h1>
              <div style={{ marginTop: 4, ...T.meta, color: M.ink }}>
                {item.subLine ? `${item.subLine} · ` : ""}Line {code ? `on ${code}` : "item"}
                {parentTitle ? ` · ${parentTitle}` : ""}
              </div>
            </section>

            <SectionCard label="Line details">
              <CardHead icon={FileText} title="Line details" />
              <div style={{ padding: "0 15px 8px" }}>
                {fields.map((f, i) => (
                  <InfoRow key={i} k={f.k} v={f.v} />
                ))}
              </div>
            </SectionCard>

            <SectionCard label="Used in">
              <CardHead icon={FileText} title="Used in" />
              <div style={{ padding: "0 15px 8px" }}>
                <InfoRow k={parentTitle || config.title} v={code || config.title} onClick={toParent} />
              </div>
            </SectionCard>

            {lineAtt ? (
              <SectionCard label="Files">
                <CardHead
                  icon={FileText}
                  title="Files"
                  trailing={
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      disabled={uploading}
                      style={{ height: 32, padding: "0 14px", borderRadius: 10, border: "none", background: uploading ? M.hairline : M.taupe, color: uploading ? M.muted : "#fff", fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, cursor: uploading ? "default" : "pointer" }}
                    >
                      {uploading ? "Uploading…" : "Upload"}
                    </button>
                  }
                />
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  capture="environment"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void upload(f);
                  }}
                />
                <div style={{ padding: "0 15px 8px" }}>
                  {files.length === 0 ? (
                    <div style={{ padding: "10px 0 6px", fontSize: 12.5, color: M.ink }}>No files yet.</div>
                  ) : (
                    files.map((f) => (
                      <a
                        key={f.id}
                        href={`/api/files/${encodeURIComponent(f.id)}/download`}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ display: "block", minHeight: 42, padding: "8px 0", borderTop: "1px solid var(--m-segment-track)", textDecoration: "none", color: M.raisin }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.filename}</div>
                        <div style={{ fontSize: 12, color: M.ink, marginTop: 2 }}>
                          {f.sizeBytes ? `${Math.round(f.sizeBytes / 1024)} KB · ` : ""}
                          {f.uploadedAt ? new Date(f.uploadedAt).toLocaleDateString() : ""}
                        </div>
                      </a>
                    ))
                  )}
                </div>
              </SectionCard>
            ) : null}

            <MoreButton label="View stock" onClick={() => navigate("/m/inventory")} />
          </>
        )}
      </DetailColumn>
    </>
  );
}
