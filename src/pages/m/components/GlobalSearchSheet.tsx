// ============================================================================
// GlobalSearchSheet — "Search All" (CHANGELOG O.1 + spec §Search): one search
// box on the Home header that searches EVERY module at once — customer / PO /
// SO / reference / doc number / product / supplier / rack / employee / case…
//
// Config-driven: instead of hand-listing fields per module (which silently
// drifted — only 7 of 20 modules were covered, the rest returned nothing), it
// reuses the SAME MODULE_CONFIGS the lists are built from. For each module it
//   • loads that module's list endpoint on open (see ../lib/search-all),
//   • matches the query against that source's declared text columns (the
//     module's real "search matches" from the spec's Filter·Sort·Search table),
//   • renders the match via the source's own toVM (correct code / title / items)
//     and navigates via the module's own detailPath.
// So every module is searchable, with the right fields, and it stays in sync as
// configs change. No new backend — pure client-side over the lists it loads.
// ============================================================================
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search, X } from "lucide-react";
import { Sheet } from "./Sheet";
import { StatusPill } from "./StatusPill";
import { M } from "../theme";
import {
  loadSearchLists,
  searchAll,
  SEARCH_URLS,
  type Group,
  type SearchLists,
} from "../lib/search-all";
import { useDebounced } from "../lib/use-debounced";

type Props = { open: boolean; onClose: () => void };

export function GlobalSearchSheet({ open, onClose }: Props) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  // Every list body received, held here so a result never depends on the read
  // cache keeping it.
  const [lists, setLists] = useState<SearchLists>(new Map());
  const [failed, setFailed] = useState(false);

  // Load every searchable list when the sheet opens (deduped by cached-fetch).
  useEffect(() => {
    if (!open) return;
    let alive = true;
    loadSearchLists((url, data, ok) => {
      if (!alive) return;
      setLists((prev) => new Map(prev).set(url, data));
      if (!ok) setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  // Debounce the fan-out: searching EVERY module on each keystroke is the
  // heaviest search in the app, so run it only after the user pauses.
  const dq = useDebounced(q);
  const groups: Group[] = useMemo(() => {
    const ql = dq.trim().toLowerCase();
    return open && ql ? searchAll(ql, lists) : [];
  }, [open, dq, lists]);

  // `dq !== q`: the typed query has not been searched yet.
  const loading = dq !== q || SEARCH_URLS.some((url) => !lists.has(url));
  // "No matches" is only true once every list has arrived.
  const note = loading
    ? "Still searching…"
    : failed
      ? "Some lists could not be loaded. Close and reopen to retry."
      : "";

  const totalHits = useMemo(
    () => groups.reduce((n, g) => n + g.results.length, 0),
    [groups],
  );

  // Reset query when the sheet re-opens (render-time, not in an effect — the
  // codebase's no-setState-in-effect rule).
  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (!open) {
      setQ("");
      setLists(new Map());
      setFailed(false);
    }
  }

  return (
    <Sheet open={open} onClose={onClose}>
      <div
        style={{
          padding: "16px 16px 8px",
          display: "flex",
          alignItems: "center",
          gap: 10,
        }}
      >
        <div
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            gap: 9,
            padding: "11px 13px",
            backgroundColor: M.card,
            border: `1px solid ${M.hairline}`,
            borderRadius: 12,
          }}
        >
          <Search size={18} strokeWidth={1.75} color={M.faint} />
          <input
            autoFocus
            value={q}
            placeholder="Search all — customer, SO, PO, product, supplier…"
            onChange={(e) => setQ(e.target.value)}
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              fontSize: 14,
              color: M.raisin,
              fontFamily: "inherit",
            }}
          />
          {q ? (
            <button
              onClick={() => setQ("")}
              aria-label="Clear"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 22,
                height: 22,
                borderRadius: "50%",
                background: M.hairline,
                border: "none",
                cursor: "pointer",
                flex: "none",
              }}
            >
              <X size={13} color={M.body} />
            </button>
          ) : null}
        </div>
        <button
          onClick={onClose}
          aria-label="Close"
          style={{
            width: 38,
            height: 38,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "transparent",
            border: "none",
            cursor: "pointer",
            fontSize: 14,
            fontWeight: 600,
            color: M.taupe,
          }}
        >
          Cancel
        </button>
      </div>

      {/* Result-count line — the "Search All" affordance: how many across how
          many modules, so the operator knows the search spans everything. */}
      {q.trim() ? (
        <div
          role="status"
          style={{
            padding: "2px 20px 6px",
            fontSize: 11.5,
            color: M.muted,
            fontWeight: 600,
          }}
        >
          {totalHits === 0
            ? note || "No matches across all modules"
            : `${totalHits} result${totalHits === 1 ? "" : "s"} in ${groups.length} module${groups.length === 1 ? "" : "s"}${note && ` · ${note}`}`}
        </div>
      ) : null}

      <div
        style={{
          padding: "4px 16px 90px",
          overflowY: "auto",
          maxHeight: "calc(85dvh - 96px)",
        }}
      >
        {q.trim().length === 0 ? (
          <div
            style={{
              color: M.muted,
              fontSize: 13,
              padding: "24px 8px",
              textAlign: "center",
              lineHeight: 1.6,
            }}
          >
            Search every module at once — customer name, SO / PO / DO / invoice
            number, product, supplier, rack, service case, or any reference.
          </div>
        ) : groups.length === 0 ? (
          <div
            style={{
              color: M.muted,
              fontSize: 13,
              padding: "24px 8px",
              textAlign: "center",
            }}
          >
            {note || "No matches. Try a document number, customer, or reference."}
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.moduleTitle} style={{ marginBottom: 14 }}>
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: 0.5,
                  textTransform: "uppercase",
                  color: M.muted,
                  padding: "6px 4px",
                }}
              >
                {g.moduleTitle} · {g.results.length}
              </div>
              {g.results.map((h) => (
                <button
                  key={h.key}
                  onClick={() => {
                    onClose();
                    if (h.path) navigate(h.path);
                  }}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    gap: 11,
                    padding: "11px 12px",
                    background: M.card,
                    border: `1px solid ${M.hairline}`,
                    borderRadius: 12,
                    marginBottom: 7,
                    cursor: "pointer",
                    fontFamily: "inherit",
                    textAlign: "left",
                    WebkitTapHighlightColor: "transparent",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 12,
                        fontWeight: 700,
                        color: M.taupe,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {h.vm.code || "—"}
                    </div>
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 600,
                        color: M.raisin,
                        marginTop: 2,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {h.vm.title}
                    </div>
                    {h.vm.items || h.vm.subLine ? (
                      <div
                        style={{
                          fontSize: 12,
                          color: M.muted,
                          marginTop: 1,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {h.vm.items || h.vm.subLine}
                      </div>
                    ) : null}
                  </div>
                  {h.vm.status ? (
                    <StatusPill
                      style={h.vm.status.style}
                      label={h.vm.status.label}
                    />
                  ) : null}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </Sheet>
  );
}
