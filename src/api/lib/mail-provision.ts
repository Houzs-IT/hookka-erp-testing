// ---------------------------------------------------------------------------
// Mail Center — personal mailbox provisioning (PRD T-012 R5).
//
// Until now an @hookka.com alias was created BY HAND in the Users settings
// dialog, so a new person had no mailbox until an administrator remembered.
// This module gives every account its address the moment it exists:
//
//   POST /api/users          (create)          → provisionPersonalMailbox
//   POST /api/users/invite   (invite)          → preProvisionInviteMailbox
//   POST /api/auth/accept-invite               → provisionPersonalMailbox
//
// Catch-all routing means mail to the new address arrives immediately; the
// email_addresses row is what maps it to the person in the Mail Center.
//
// Every entry point is best-effort: a provisioning hiccup must never fail
// account creation. Callers wrap the await in try/catch and log.
// ---------------------------------------------------------------------------
import { MAIL_DOMAIN } from "./mail-threading";
import { ensureMailSchema } from "../routes/mail-center";
import { memoizeSelfApply, runSelfApply } from "./self-apply";

// A pre-provisioned invite row is tagged this way in created_by so the
// accept step can find and link it even if the person changed their display
// name on the accept form (which would change the DERIVED address).
export function inviteMarker(email: string): string {
  return `invite:${email.trim().toLowerCase()}`;
}

/** Strip accents, keep [a-z0-9], so "Wei Siāng" → "wei.siang". */
function slugPart(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * The default personal address for a person: `first.last@hookka.com`.
 *
 * - A login email already on the company domain IS the mailbox.
 * - Otherwise the display name becomes first.last (every word joined with a
 *   dot, so "Lim Wei Siang" → lim.wei.siang); a one-word name is used as-is.
 * - With no usable name, the login email's local part is used.
 * Returns "" when nothing usable is available (the caller then skips).
 */
export function derivePersonalAddress(
  displayName: string | null | undefined,
  email: string | null | undefined,
  domain: string = MAIL_DOMAIN,
): string {
  const login = String(email ?? "").trim().toLowerCase();
  if (login.endsWith(`@${domain}`)) return login;

  const words = String(displayName ?? "")
    .split(/\s+/)
    .map(slugPart)
    .filter(Boolean);
  let local = words.join(".");
  if (!local) local = slugPart(login.split("@")[0] ?? "");
  if (!local) return "";
  return `${local}@${domain}`;
}

/** `first.last2@` for the second person of the same name, etc. */
export function nthAddress(address: string, n: number): string {
  if (n <= 1) return address;
  const at = address.indexOf("@");
  return `${address.slice(0, at)}${n}${address.slice(at)}`;
}

type AddressRow = {
  id: string;
  address: string;
  assignedUserId?: string | null;
  assigned_user_id?: string | null;
  createdBy?: string | null;
  created_by?: string | null;
};

export type ProvisionArgs = {
  orgId: string;
  userId: string;
  email: string;
  displayName?: string | null;
  department?: string | null;
  position?: string | null;
  /** The acting admin's user id (null on self-service accept-invite). */
  createdBy?: string | null;
};

export type ProvisionResult =
  | { address: string; status: "existing" | "linked" | "created" }
  | null;

/**
 * Ensure `userId` owns a personal mailbox. Idempotent:
 *   1. already has an assigned address → returned untouched;
 *   2. an unassigned row exists for the derived address, or one was
 *      pre-provisioned for this invite email → linked to the user;
 *   3. otherwise a fresh row is inserted (first.last2@ … when the name is
 *      already taken by someone else).
 */
export async function provisionPersonalMailbox(
  db: D1Database,
  args: ProvisionArgs,
): Promise<ProvisionResult> {
  const { orgId, userId } = args;
  const name = (args.displayName ?? "").trim();
  const now = new Date().toISOString();
  // A brand-new environment may create its first user before any Mail
  // Center route has run — the tables are runtime-created there.
  await ensureMailSchema(db);

  // 1. Already provisioned (or hand-assigned by an admin) — nothing to do.
  const owned = await db
    .prepare(
      `SELECT id, address FROM email_addresses
        WHERE org_id = ? AND assigned_user_id = ? LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<AddressRow>();
  if (owned?.address) return { address: owned.address, status: "existing" };

  // 2a. A row pre-provisioned at invite time for this login email.
  const marker = inviteMarker(args.email);
  const invited = await db
    .prepare(
      `SELECT id, address FROM email_addresses
        WHERE org_id = ? AND assigned_user_id IS NULL AND created_by = ? LIMIT 1`,
    )
    .bind(orgId, marker)
    .first<AddressRow>();
  if (invited?.id) {
    await linkRow(db, orgId, invited.id, args, now);
    return { address: invited.address, status: "linked" };
  }

  const base = derivePersonalAddress(name, args.email);
  if (!base) return null;

  // 2b / 3. Walk first.last@, first.last2@, … until we find an unassigned row
  // to link or a free address to insert.
  for (let n = 1; n <= 20; n++) {
    const address = nthAddress(base, n);
    const existing = await db
      .prepare(
        `SELECT id, address, assigned_user_id FROM email_addresses
          WHERE org_id = ? AND lower(address) = ? LIMIT 1`,
      )
      .bind(orgId, address)
      .first<AddressRow>();
    if (!existing) {
      await db
        .prepare(
          `INSERT INTO email_addresses
             (id, org_id, address, label, assigned_user_id, assigned_user_name,
              assigned_dept, assigned_position, active, created_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          orgId,
          address,
          name || null,
          userId,
          name || args.email,
          (args.department ?? "").trim() || null,
          (args.position ?? "").trim() || null,
          now,
          args.createdBy ?? "system:provision",
        )
        .run();
      return { address, status: "created" };
    }
    const owner = existing.assignedUserId ?? existing.assigned_user_id ?? null;
    if (!owner) {
      await linkRow(db, orgId, existing.id, args, now);
      return { address: existing.address, status: "linked" };
    }
    // Taken by someone else — try the next suffix.
  }
  return null;
}

async function linkRow(
  db: D1Database,
  orgId: string,
  rowId: string,
  args: ProvisionArgs,
  now: string,
): Promise<void> {
  const name = (args.displayName ?? "").trim();
  await db
    .prepare(
      `UPDATE email_addresses
          SET assigned_user_id = ?,
              assigned_user_name = ?,
              assigned_dept = COALESCE(assigned_dept, ?),
              assigned_position = COALESCE(assigned_position, ?),
              label = COALESCE(label, ?),
              active = 1,
              created_at = COALESCE(created_at, ?)
        WHERE org_id = ? AND id = ?`,
    )
    .bind(
      args.userId,
      name || args.email,
      (args.department ?? "").trim() || null,
      (args.position ?? "").trim() || null,
      name || null,
      now,
      orgId,
      rowId,
    )
    .run();
}

/**
 * Reserve the personal address when an invite is SENT, so mail addressed to
 * the newcomer is captured under their name before they accept. The row is
 * unassigned and tagged with the invite marker; accept-invite links it.
 * Skipped when the derived address already exists (someone else's, or a
 * previous invite to the same person).
 */
export async function preProvisionInviteMailbox(
  db: D1Database,
  args: {
    orgId: string;
    email: string;
    displayName?: string | null;
    createdBy?: string | null;
  },
): Promise<string | null> {
  const address = derivePersonalAddress(args.displayName, args.email);
  if (!address) return null;
  await ensureMailSchema(db);
  const existing = await db
    .prepare(
      `SELECT id FROM email_addresses WHERE org_id = ? AND lower(address) = ? LIMIT 1`,
    )
    .bind(args.orgId, address)
    .first<{ id: string }>();
  if (existing) return null;
  const name = (args.displayName ?? "").trim();
  await db
    .prepare(
      `INSERT INTO email_addresses
         (id, org_id, address, label, assigned_user_id, assigned_user_name,
          active, created_at, created_by)
       VALUES (?, ?, ?, ?, NULL, ?, 1, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      args.orgId,
      address,
      name || null,
      name || args.email,
      new Date().toISOString(),
      inviteMarker(args.email),
    )
    .run();
  return address;
}

// ---------------------------------------------------------------------------
// Disabling a member (Houzs parity row 25, like Houzs closePersonalMailOnDisable).
//
// The person's mailbox (every address assigned to them) is closed — active = 0,
// so it drops out of every Mail Center scope and the send-from list — and every
// mailbox grant they held is removed, so re-enabling them later does not quietly
// hand back shared mailboxes. Colleagues' grants ON the closed mailbox stay, so
// reopening it restores their view. Rows are kept, never deleted: the mail
// history stays, and an admin can reassign the address.
// ---------------------------------------------------------------------------
export async function closePersonalMailOnDisable(
  db: D1Database,
  userId: string,
  opts: { keepGrants?: boolean; with?: D1PreparedStatement[] } = {},
): Promise<{ closed: string[]; grantsRemoved: number }> {
  await ensureMailSchema(db);
  // A disable through the AI connector (#1764 review): the owner allows a
  // deactivate but never a delete, so the grants are kept as data first —
  // copied to email_address_access_archive — and put back when the connector
  // re-enables the account (restoreArchivedGrants). The live table loses them
  // exactly as before, so a disabled account holds no mailbox access.
  if (opts.keepGrants) await ensureArchive(db);
  const owned = await db
    .prepare(
      `SELECT address FROM email_addresses WHERE assigned_user_id = ? AND active = 1`,
    )
    .bind(userId)
    .all<{ address: string }>();
  // One batch (all-or-nothing, #1764 follow-up): a failed archive can never
  // leave a disabled account's grants live, and a failed delete never leaves
  // an archive row for grants that were not removed. `with` = the caller's own
  // statements in the same batch (users.ts: the account's UPDATE), so the
  // account is disabled exactly when its mailbox access is closed.
  const at = new Date().toISOString();
  const pre = opts.with ?? [];
  const stmts = [
    ...pre,
    ...(opts.keepGrants ? [archiveStatement(db, userId, at)] : []),
    db.prepare(`DELETE FROM email_address_access WHERE user_id = ?`).bind(userId),
    db.prepare(`UPDATE email_addresses SET active = 0 WHERE assigned_user_id = ? AND active = 1`).bind(userId),
  ];
  const res = await db.batch(stmts);
  const grants = res[pre.length + (opts.keepGrants ? 1 : 0)];
  return {
    closed: (owned.results ?? []).map((r) => r.address),
    grantsRemoved: Number(
      (grants as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0,
    ),
  };
}

// Archive history (#1764 follow-up): every disable adds its own rows
// (id = "<grant id>@<archived at>", grant_id = the grant), so an earlier
// disable / re-enable cycle is never overwritten. Rows from before this change
// have id = the grant id and no grant_id. address_owner is who the mailbox was
// assigned to then ("" = nobody); a mailbox given to someone else since is not
// handed back.
const ARCHIVE_DDL = [
  `CREATE TABLE IF NOT EXISTS email_address_access_archive (
   id TEXT PRIMARY KEY,
   org_id TEXT NOT NULL DEFAULT 'hookka',
   address_id TEXT NOT NULL,
   user_id TEXT NOT NULL,
   created_at TEXT,
   created_by TEXT,
   archived_at TEXT NOT NULL,
   restored_at TEXT,
   grant_id TEXT,
   address_owner TEXT
 )`,
  `ALTER TABLE email_address_access_archive ADD COLUMN IF NOT EXISTS grant_id TEXT`,
  `ALTER TABLE email_address_access_archive ADD COLUMN IF NOT EXISTS address_owner TEXT`,
  `CREATE INDEX IF NOT EXISTS ix_email_access_archive_user ON email_address_access_archive (user_id, restored_at)`,
];

// Once per isolate, not on every request (#1764 follow-up): the same DDL ships
// as migrations-postgres/0263_mail_access_archive.sql; this guarded init only
// covers a database the migration has not reached yet (migrations are applied
// by hand here). A failed round leaves the memo unset, so the next call retries.
let archiveReady: Promise<void> | null = null;
async function ensureArchive(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => archiveReady,
    (p) => {
      archiveReady = p;
    },
    () => runSelfApply(db as unknown as Parameters<typeof runSelfApply>[0], "mail.access-archive", ARCHIVE_DDL),
  );
}

/** For tests — forget the once-per-isolate memo. */
export function _resetArchiveMemoForTests(): void {
  archiveReady = null;
}

function archiveStatement(db: D1Database, userId: string, at: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO email_address_access_archive (id, grant_id, org_id, address_id, user_id, created_at, created_by, address_owner, archived_at)
       SELECT g.id || '@' || ?, g.id, g.org_id, g.address_id, g.user_id, g.created_at, g.created_by, COALESCE(e.assigned_user_id, ''), ?
         FROM email_address_access g LEFT JOIN email_addresses e ON e.id = g.address_id
        WHERE g.user_id = ?
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(at, at, userId);
}

/** Copy a user's mailbox grants to the archive (kept as data; never deleted from there). */
export async function archiveGrants(db: D1Database, userId: string): Promise<void> {
  await ensureArchive(db);
  await archiveStatement(db, userId, new Date().toISOString()).run();
}

export type ArchivedGrant = { id: string; address: string; restore: boolean; why?: string };

/**
 * The grants a connector re-enable would hand back, and those it would not
 * (the mailbox is gone, closed, or assigned to someone else since). Shown in
 * the approval summary before the re-enable runs.
 */
export async function archivedGrantsPreview(db: D1Database, userId: string): Promise<ArchivedGrant[]> {
  await ensureArchive(db);
  const rows = await db
    .prepare(
      `SELECT a.id AS aid, a.address_owner AS ownerthen, e.address AS addr, e.active AS isactive, e.assigned_user_id AS ownernow
         FROM email_address_access_archive a LEFT JOIN email_addresses e ON e.id = a.address_id
        WHERE a.user_id = ? AND a.restored_at IS NULL
        ORDER BY a.archived_at ASC`,
    )
    .bind(userId)
    .all<{ aid: string; ownerthen: string | null; addr: string | null; isactive: number | null; ownernow: string | null }>();
  return (rows.results ?? []).map((r) => {
    const address = r.addr ?? "(a mailbox that no longer exists)";
    // Their own mailbox is reopened by the same re-enable.
    if (!r.addr) return { id: r.aid, address, restore: false, why: "the mailbox no longer exists" };
    const ownerNow = r.ownernow ?? "";
    if (Number(r.isactive) !== 1 && ownerNow !== userId) return { id: r.aid, address, restore: false, why: "the mailbox has been closed" };
    // Archived before the owner was recorded: whether it was reassigned since cannot be checked, so it is not handed back.
    if (r.ownerthen === null || r.ownerthen === undefined) return { id: r.aid, address, restore: false, why: "it cannot be checked whether the mailbox changed hands — grant it again in Mail Center" };
    if (ownerNow !== r.ownerthen) return { id: r.aid, address, restore: false, why: "the mailbox has been given to someone else" };
    return { id: r.aid, address, restore: true };
  });
}

/** The statements that put back the restorable grants and mark every archived row (kept as data). */
function restoreStatements(db: D1Database, list: ArchivedGrant[], at: string): { stmts: D1PreparedStatement[]; inserts: number[] } {
  const stmts: D1PreparedStatement[] = [];
  const inserts: number[] = [];
  for (const g of list) {
    if (g.restore) {
      inserts.push(stmts.length);
      stmts.push(
        db
          .prepare(
            `INSERT INTO email_address_access (id, org_id, address_id, user_id, created_at, created_by)
             SELECT COALESCE(grant_id, id), org_id, address_id, user_id, created_at, created_by FROM email_address_access_archive WHERE id = ?
             ON CONFLICT DO NOTHING`,
          )
          .bind(g.id),
      );
    }
    stmts.push(
      db
        .prepare("UPDATE email_address_access_archive SET restored_at = ? WHERE id = ? AND restored_at IS NULL")
        .bind(g.restore ? at : `not restored (${g.why}) ${at}`, g.id),
    );
  }
  return { stmts, inserts };
}

/** Put back the grants a connector disable archived (marked restored, never deleted). */
export async function restoreArchivedGrants(db: D1Database, userId: string): Promise<number> {
  await ensureMailSchema(db);
  const list = await archivedGrantsPreview(db, userId);
  if (!list.length) return 0;
  const { stmts, inserts } = restoreStatements(db, list, new Date().toISOString());
  const res = await db.batch(stmts);
  return inserts.reduce((n, i) => n + Number((res[i] as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0), 0);
}

/**
 * A re-enable, all-or-nothing (#1764 follow-up): the caller's own statements
 * (`with`: the account's UPDATE), their own mailbox reopened, and — through
 * the AI connector — the archived grants put back (else settled). If any part
 * fails nothing is written, and the caller can say which mailboxes it was
 * giving back (`planned`).
 */
export async function reenableMailbox(
  db: D1Database,
  userId: string,
  opts: { keepGrants?: boolean; with?: D1PreparedStatement[] } = {},
): Promise<{ restored: string[]; notRestored: { address: string; why: string }[] }> {
  await ensureMailSchema(db);
  await ensureArchive(db);
  const list = opts.keepGrants ? await archivedGrantsPreview(db, userId) : [];
  const at = new Date().toISOString();
  const restore = opts.keepGrants
    ? restoreStatements(db, list, at).stmts
    : [db.prepare("UPDATE email_address_access_archive SET restored_at = ? WHERE user_id = ? AND restored_at IS NULL").bind(`not restored (re-enabled in the ERP) ${at}`, userId)];
  await db.batch([
    ...(opts.with ?? []),
    db.prepare(`UPDATE email_addresses SET active = 1 WHERE assigned_user_id = ? AND active = 0`).bind(userId),
    ...restore,
  ]);
  return {
    restored: [...new Set(list.filter((g) => g.restore).map((g) => g.address))],
    notRestored: list.filter((g) => !g.restore).map((g) => ({ address: g.address, why: g.why ?? "" })),
  };
}

/**
 * A re-enable in the ERP itself does not hand grants back (the design above);
 * mark any archived ones as settled so a later connector re-enable never
 * restores stale access. Kept as data.
 */
export async function settleArchivedGrants(db: D1Database, userId: string): Promise<void> {
  await ensureArchive(db);
  await db
    .prepare("UPDATE email_address_access_archive SET restored_at = ? WHERE user_id = ? AND restored_at IS NULL")
    .bind(`not restored (re-enabled in the ERP) ${new Date().toISOString()}`, userId)
    .run();
}

/**
 * Re-enabling opens their own mailbox again (like Houzs reopenPersonalMailbox);
 * shared mailboxes come back only when an admin grants them.
 */
export async function reopenPersonalMailbox(
  db: D1Database,
  userId: string,
): Promise<void> {
  await ensureMailSchema(db);
  await db
    .prepare(
      `UPDATE email_addresses SET active = 1 WHERE assigned_user_id = ? AND active = 0`,
    )
    .bind(userId)
    .run();
}
