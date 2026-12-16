// In-memory mcp_pending_actions + kv_config for the AI connector change tests
// (tests/mcp-change.test.mjs, tests/mcp-write-coverage.test.mjs).
// ── in-memory mcp_pending_actions + kv_config ───────────────────────────────
export function fakeDb() {
  const rows = new Map();
  const kv = new Map();
  const db = {
    rows,
    kv,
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
            const [id, token_id, user_id, kind, payload_json, summary, created_at, expires_at] = args;
            rows.set(id, { id, token_id, user_id, kind, payload_json, summary, created_at, expires_at, used_at: null, cancelled_at: null, awaiting_since: null });
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET result_status")) {
            const r = rows.get(args[2]);
            if (r) Object.assign(r, { result_status: args[0], result_note: args[1], payload_json: "{}" });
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
          if (q.startsWith("SELECT key, value FROM kv_config WHERE key IN")) return { results: args.filter((k) => kv.has(k)).map((k) => ({ key: k, value: kv.get(k) })) };
          throw new Error(`unexpected all: ${q}`);
        },
        async first() {
          const live = (r, tok, user, now) => r && r.token_id === tok && r.user_id === user && !r.used_at && !r.cancelled_at && r.expires_at > now;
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
            const [user, since] = args;
            return { n: [...rows.values()].filter((r) => r.user_id === user && r.used_at && r.used_at >= since).length };
          }
          if (q.startsWith("SELECT value FROM kv_config")) return kv.has(args[0]) ? { value: kv.get(args[0]) } : null;
          throw new Error(`unexpected first: ${q}`);
        },
      };
      return stmt;
    },
  };
  return db;
}

