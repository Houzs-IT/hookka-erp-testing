// In-memory mcp_pending_actions + kv_config for the AI connector change tests
// (tests/mcp-change.test.mjs, tests/mcp-write-coverage.test.mjs).
// ── in-memory mcp_pending_actions + kv_config ───────────────────────────────
export function fakeDb() {
  const rows = new Map();
  const kv = new Map();
  /** mcp_ai_changes (lib/mcp-undo.ts): one row per AI change that ran. */
  const changes = new Map();
  /** mcp_bulk_row_results (lib/mcp-bulk.ts): one row per bulk row started, key "id|row_no". */
  const bulk = new Map();
  const db = {
    rows,
    kv,
    changes,
    bulk,
    batches: 0,
    /** All-or-nothing like the real adapter's batch (one transaction): kv is restored if a statement throws. */
    async batch(stmts) {
      db.batches += 1;
      const snapshot = new Map(kv);
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        return out;
      } catch (e) {
        kv.clear();
        for (const [k, v] of snapshot) kv.set(k, v);
        throw e;
      }
    },
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      let args = [];
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async run() {
          if (q.startsWith("CREATE") || q.startsWith("ALTER")) return {};
          if (q.startsWith("UPDATE mcp_pending_actions SET payload_json = '{}' WHERE used_at IS NULL AND expires_at <=")) return {};
          if (q.startsWith("INSERT INTO mcp_pending_actions")) {
            const [id, token_id, user_id, kind, payload_json, summary, created_at, expires_at, awaiting_since = null] = args;
            rows.set(id, { id, token_id, user_id, kind, payload_json, summary, created_at, expires_at, used_at: null, cancelled_at: null, awaiting_since });
            return {};
          }
          if (q.startsWith("UPDATE mcp_bulk_row_results SET done_at") && q.includes("row_json IS NULL")) {
            const [done_at, row_json, id, row_no] = args;
            const r = bulk.get(`${id}|${row_no}`);
            if (r && !r.row_json) Object.assign(r, { done_at, row_json });
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET result_status = 200")) {
            const r = rows.get(args[1]);
            if (r && r.user_id === args[2]) Object.assign(r, { result_status: 200, result_note: args[0], payload_json: "{}" });
            return {};
          }
          if (q.startsWith("UPDATE mcp_bulk_row_results SET done_at")) {
            const [done_at, row_json, id, row_no] = args;
            if (db.failBulkFinishAt && row_no >= db.failBulkFinishAt) throw new Error("db write failed (test)");
            const r = bulk.get(`${id}|${row_no}`);
            if (r) Object.assign(r, { done_at, row_json });
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET weight")) {
            const r = rows.get(args[1]);
            if (r) r.weight = args[0];
            return {};
          }
          if (q.startsWith("INSERT INTO mcp_ai_changes")) {
            const [id, user_id, user_name, done_at, module, title, tier, plan_json, reason, undo_of] = args;
            if (!changes.has(id)) changes.set(id, { id, user_id, user_name, done_at, module, title, tier, plan_json, reason, undo_of, undo_cid: null, undone_at: null, undone_by: null });
            return {};
          }
          if (q.startsWith("UPDATE mcp_ai_changes SET undone_at")) {
            const [at, by, id] = args;
            const r = changes.get(id);
            if (r && !r.undone_at) Object.assign(r, { undone_at: at, undone_by: by });
            return {};
          }
          if (q.startsWith("UPDATE mcp_ai_changes SET undo_cid")) {
            const r = changes.get(args[1]);
            if (r) r.undo_cid = args[0];
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET result_status")) {
            const r = rows.get(args[2]);
            if (r && q.includes("AND result_status IS NULL") && r.result_status !== undefined && r.result_status !== null) return {};
            if (r && q.includes("awaiting_since IS NOT NULL") && (!r.awaiting_since || r.kind !== "change")) return {};
            if (r) Object.assign(r, { result_status: args[0], result_note: args[1] }, q.includes("payload_json = '{}'") ? { payload_json: "{}" } : {});
            return {};
          }
          if (q.startsWith("INSERT INTO kv_config")) {
            kv.set(args[0], args[1]);
            return {};
          }
          throw new Error(`unexpected run: ${q}`);
        },
        async all() {
          if (q.startsWith("SELECT id, summary, payload_json, awaiting_since")) {
            const [user, since] = args;
            return { results: [...rows.values()].filter((r) => r.user_id === user && r.awaiting_since && r.awaiting_since >= since) };
          }
          if (q.startsWith("SELECT * FROM mcp_ai_changes WHERE done_at >= ?")) {
            const [since, ...rest] = args;
            const user = q.includes("AND user_id = ?") ? rest[0] : null;
            const lim = rest[rest.length - 1];
            return { results: [...changes.values()].filter((r) => r.done_at >= since && (!user || r.user_id === user)).sort((a, b) => (a.done_at < b.done_at ? 1 : -1)).slice(0, lim) };
          }
          if (q.startsWith("SELECT id, row_no, record, total, started_at, done_at, row_json FROM mcp_bulk_row_results WHERE user_id = ? AND id IN")) {
            const [user, ...ids] = args;
            return { results: [...bulk.values()].filter((r) => r.user_id === user && ids.includes(r.id)).sort((a, b) => (a.id === b.id ? a.row_no - b.row_no : a.id < b.id ? -1 : 1)) };
          }
          if (q.startsWith("SELECT id FROM mcp_pending_actions WHERE id IN")) {
            const now = args[args.length - 1];
            const ids = args.slice(0, -1);
            return { results: ids.map((id) => rows.get(id)).filter((r) => r && !r.used_at && !r.cancelled_at && r.expires_at > now).map((r) => ({ id: r.id })) };
          }
          if (q.startsWith("SELECT key, value FROM kv_config WHERE key IN")) return { results: args.filter((k) => kv.has(k)).map((k) => ({ key: k, value: kv.get(k) })) };
          throw new Error(`unexpected all: ${q}`);
        },
        async first() {
          if (q.startsWith("UPDATE mcp_pending_actions SET used_at = NULL")) {
            const r = rows.get(args[0]);
            if (!r || r.user_id !== args[1] || !r.used_at || r.cancelled_at || (r.result_status ?? null) !== null) return null;
            r.used_at = null;
            return { id: r.id };
          }
          const live = (r, tok, user, now) => r && r.token_id === tok && r.user_id === user && !r.used_at && !r.cancelled_at && r.expires_at > now;
          if (q.startsWith("INSERT INTO mcp_bulk_row_results")) {
            const [id, row_no, user_id, record, total, started_at, done_at = null, row_json = null] = args;
            if (db.failBulkStartAt && row_no >= db.failBulkStartAt) throw new Error("db write failed (test)");
            const k = `${id}|${row_no}`;
            if (bulk.has(k)) return null;
            bulk.set(k, { id, row_no, user_id, record, total, started_at, done_at, row_json });
            return { row_no };
          }
          if (q.startsWith("SELECT user_id, awaiting_since, expires_at, used_at, cancelled_at FROM mcp_pending_actions WHERE id = ?")) {
            const r = rows.get(args[0]);
            return r ? { user_id: r.user_id, awaiting_since: r.awaiting_since, expires_at: r.expires_at, used_at: r.used_at, cancelled_at: r.cancelled_at } : null;
          }
          if (q.startsWith("SELECT result_status FROM mcp_pending_actions WHERE id = ?")) {
            const r = rows.get(args[0]);
            return r ? { result_status: r.result_status ?? null } : null;
          }
          if (q.startsWith("SELECT user_id, payload_json, used_at, result_status FROM mcp_pending_actions WHERE id = ?")) {
            const r = rows.get(args[0]);
            return r ? { user_id: r.user_id, payload_json: r.payload_json, used_at: r.used_at, result_status: r.result_status ?? null } : null;
          }
          if (q.startsWith("SELECT user_id, kind, payload_json, awaiting_since, expires_at, used_at, cancelled_at, result_status, result_note FROM mcp_pending_actions WHERE id = ?")) {
            const r = rows.get(args[0]);
            return r ? { ...r } : null;
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET payload_json = '{}' WHERE id = ? AND user_id = ?")) {
            const r = rows.get(args[0]);
            if (!r || r.user_id !== args[1] || r.payload_json === "{}") return null;
            r.payload_json = "{}";
            return { id: r.id };
          }
          if (q.startsWith("SELECT kind FROM mcp_pending_actions")) {
            const [id, tok, user, now] = args;
            const r = rows.get(id);
            return live(r, tok, user, now) ? { kind: r.kind } : null;
          }
          if (q.startsWith("SELECT kind, payload_json, awaiting_since FROM mcp_pending_actions")) {
            const [id, tok, user, now] = args;
            const r = rows.get(id);
            return live(r, tok, user, now) ? { kind: r.kind, payload_json: r.payload_json, awaiting_since: r.awaiting_since } : null;
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET awaiting_since")) {
            const [now, exp, id, tok, user, now2] = args;
            const r = rows.get(id);
            if (!live(r, tok, user, now2) || r.awaiting_since) return null;
            Object.assign(r, { awaiting_since: now, expires_at: exp });
            return { id };
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET used_at") && q.includes("token_id")) {
            // the AI's confirm_action: never a row that waits for the in-app Approve
            const [now, id, tok, user, now2] = args;
            const r = rows.get(id);
            if (!live(r, tok, user, now2) || r.awaiting_since) return null;
            r.used_at = now;
            return { kind: r.kind, payloadJson: r.payload_json, summary: r.summary };
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET used_at")) {
            // the person's Approve in Hookka
            const [now, id, user, now2] = args;
            const r = rows.get(id);
            if (!r || r.user_id !== user || !r.awaiting_since || r.used_at || r.cancelled_at || !(r.expires_at > now2)) return null;
            r.used_at = now;
            return { kind: r.kind, payloadJson: r.payload_json, summary: r.summary };
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET cancelled_at") && q.includes("awaiting_since")) {
            const [now, id, user] = args;
            const r = rows.get(id);
            if (!r || r.user_id !== user || !r.awaiting_since || r.used_at || r.cancelled_at) return null;
            Object.assign(r, { cancelled_at: now, payload_json: "{}" });
            return { id };
          }
          if (q.startsWith("SELECT COUNT(*) AS n FROM mcp_pending_actions") && q.includes("awaiting_since IS NOT NULL")) {
            const [user, now] = args;
            return { n: [...rows.values()].filter((r) => r.user_id === user && r.awaiting_since && !r.used_at && !r.cancelled_at && r.expires_at > now).length };
          }
          if (q.startsWith("SELECT COUNT(*) AS n FROM mcp_pending_actions")) {
            // weighted like the real query: a bulk row counts `weight` times
            const [user, since] = args;
            return { n: [...rows.values()].filter((r) => r.user_id === user && r.used_at && r.used_at >= since).reduce((t, r) => t + Math.max(1, r.weight ?? 1), 0) };
          }
          if (q.startsWith("SELECT weight FROM mcp_pending_actions")) {
            const r = rows.get(args[0]);
            return r && r.user_id === args[1] ? { weight: r.weight ?? null } : null;
          }
          if (q.startsWith("SELECT * FROM mcp_ai_changes WHERE id = ?")) return changes.get(args[0]) ?? null;
          if (q.startsWith("SELECT value FROM kv_config")) return kv.has(args[0]) ? { value: kv.get(args[0]) } : null;
          throw new Error(`unexpected first: ${q}`);
        },
      };
      return stmt;
    },
  };
  return db;
}

