// A D1-shaped in-memory fake for the mailbox-grant statements of
// src/api/lib/mail-provision.ts (CI's Node has no node:sqlite) — no real data.
// batch() is all-or-nothing like D1 / the Postgres adapter; `failOn` makes a
// matching statement throw. Schema DDL and unknown reads are no-ops.
export function grantsDb({ failOn = null, failWith = () => new Error("grantsDb: forced failure") } = {}) {
  const live = new Map(); // grant id -> { id, org_id, address_id, user_id }
  const archive = new Map(); // archive id -> row
  const addresses = new Map(); // address id -> { id, address, active, assigned_user_id }
  const users = new Map(); // user id -> { id, isActive, role, ... } (the account row users.ts writes in the same batch)
  const norm = (sql) => sql.replace(/\s+/g, " ").trim();
  const run = (sql, args) => {
    const q = norm(sql);
    if (failOn && failOn.test(q)) throw failWith();
    let changes = 0;
    if (/^(CREATE|ALTER) /.test(q)) return 0;
    if (/^INSERT INTO email_address_access_archive \(id, grant_id, .* FROM email_address_access g LEFT JOIN email_addresses e ON e\.id = g\.address_id WHERE g\.user_id = \? ON CONFLICT \(id\) DO NOTHING$/.test(q)) {
      const [at, at2, user] = args;
      for (const g of live.values()) {
        if (g.user_id !== user) continue;
        const id = `${g.id}@${at}`;
        if (archive.has(id)) continue;
        archive.set(id, { ...g, id, grant_id: g.id, address_owner: addresses.get(g.address_id)?.assigned_user_id ?? "", archived_at: at2, restored_at: null });
        changes++;
      }
    } else if (q === "DELETE FROM email_address_access WHERE user_id = ?") {
      for (const [id, r] of live) if (r.user_id === args[0]) (live.delete(id), changes++);
    } else if (q === "UPDATE email_addresses SET active = 1 WHERE assigned_user_id = ? AND active = 0") {
      for (const a of addresses.values()) if (a.assigned_user_id === args[0] && a.active === 0) (a.active = 1, changes++);
    } else if (q.startsWith("UPDATE users SET email = ?, role = ?, displayName = ?, isActive = ?, department = ?, position = ?, reports_to = ? WHERE id = ?")) {
      const [email, role, displayName, isActive, department, position, reportsTo, id] = args;
      if (users.has(id)) (users.set(id, { ...users.get(id), email, role, displayName, isActive, department, position, reportsTo }), changes++);
    } else if (q === "UPDATE email_addresses SET active = 0 WHERE assigned_user_id = ? AND active = 1") {
      for (const a of addresses.values()) if (a.assigned_user_id === args[0] && a.active === 1) (a.active = 0, changes++);
    } else if (/^INSERT INTO email_address_access \(id, org_id, address_id, user_id, created_at, created_by\) SELECT COALESCE\(grant_id, id\), .* FROM email_address_access_archive WHERE id = \? ON CONFLICT DO NOTHING$/.test(q)) {
      const r = archive.get(args[0]);
      const gid = r?.grant_id ?? r?.id;
      if (r && !live.has(gid) && ![...live.values()].some((x) => x.address_id === r.address_id && x.user_id === r.user_id)) {
        live.set(gid, { id: gid, org_id: r.org_id, address_id: r.address_id, user_id: r.user_id });
        changes++;
      }
    } else if (q === "UPDATE email_address_access_archive SET restored_at = ? WHERE id = ? AND restored_at IS NULL") {
      const r = archive.get(args[1]);
      if (r && r.restored_at === null) (r.restored_at = args[0], changes++);
    } else if (q === "UPDATE email_address_access_archive SET restored_at = ? WHERE user_id = ? AND restored_at IS NULL") {
      for (const r of archive.values()) if (r.user_id === args[1] && r.restored_at === null) (r.restored_at = args[0], changes++);
    } else if (/DELETE|INSERT|UPDATE/.test(q) && /email_address/.test(q)) {
      throw new Error(`grantsDb: unexpected statement ${q}`);
    }
    return changes;
  };
  const all = (sql, args) => {
    const q = norm(sql);
    if (q === "SELECT address FROM email_addresses WHERE assigned_user_id = ? AND active = 1") {
      return [...addresses.values()].filter((a) => a.assigned_user_id === args[0] && a.active === 1).map((a) => ({ address: a.address }));
    }
    if (/^SELECT a\.id AS aid, .* FROM email_address_access_archive a LEFT JOIN email_addresses e ON e\.id = a\.address_id WHERE a\.user_id = \? AND a\.restored_at IS NULL ORDER BY a\.archived_at ASC$/.test(q)) {
      return [...archive.values()]
        .filter((r) => r.user_id === args[0] && r.restored_at === null)
        .map((r) => {
          const e = addresses.get(r.address_id);
          return { aid: r.id, ownerthen: r.address_owner ?? null, addr: e?.address ?? null, isactive: e ? e.active : null, ownernow: e ? e.assigned_user_id ?? null : null };
        });
    }
    return [];
  };
  const snapshot = () => JSON.stringify([[...live], [...archive], [...addresses], [...users]]);
  const restore = (s) => {
    const [l, a, d, u] = JSON.parse(s);
    live.clear(), archive.clear(), addresses.clear(), users.clear();
    for (const [k, v] of l) live.set(k, v);
    for (const [k, v] of a) archive.set(k, v);
    for (const [k, v] of d) addresses.set(k, v);
    for (const [k, v] of u) users.set(k, v);
  };
  const prepare = (sql) => {
    let args = [];
    const s = {
      bind: (...a) => ((args = a), s),
      run: async () => ({ meta: { changes: run(sql, args) } }),
      all: async () => ({ results: all(sql, args) }),
      first: async () => all(sql, args)[0] ?? null,
    };
    return s;
  };
  const batch = async (xs) => {
    const before = snapshot();
    try {
      const out = [];
      for (const x of xs) out.push(await x.run());
      return out;
    } catch (e) {
      restore(before);
      throw e;
    }
  };
  return { prepare, batch, exec: async () => {}, live, archive, addresses, users };
}
