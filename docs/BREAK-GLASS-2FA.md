# Break-glass: clear one person's two-factor sign-in

> **Last verified: 2026-12-16** (branch `fix/security-hk-02-08`, PR #1768): written against `src/api/lib/totp-guard.ts` (incl. the pending-setup columns), `src/api/routes/auth-totp.ts` and `src/api/routes/users.ts` at this commit.

Use this **only** when nobody can fix the problem in the app:

1. **Self-service first.** A person who still has a recovery code signs in with password + recovery code. Hookka then opens a 15-minute window in which they can set up a new phone on `/setup-2fa`, or turn 2FA off, with their password only (`grantRecoveryReenroll` / `claimRecoveryReenroll` in `src/api/lib/totp-guard.ts`). A new phone replaces the old one only when its first code is confirmed (`startPendingSetup` / `commitPendingSetup`); an abandoned setup leaves the old 2FA and recovery codes working.
2. **Another Super Admin** uses Settings → Users → **Reset 2FA**. This needs their own current authenticator code and cannot target themselves (`POST /api/users/:id/reset-2fa`).
3. **Break-glass (this page):** every Super Admin is locked out at once, for example the last one lost both phone and recovery codes.

## Who may run it

The database owner, from a trusted machine, with a second person watching. Record who ran it and why in the audit row below.

## The SQL

Replace `<USER_ID>`, `<OPERATOR_NAME>` and `<REASON>`. Run it as one transaction. It touches exactly one user.

```sql
BEGIN;

-- 1. Look first: exactly one row, the right person. Prints no secret.
SELECT id, email, role, totp_enrolled_at IS NOT NULL AS has_2fa
  FROM users
 WHERE id = '<USER_ID>';

-- 2. Clear that person's 2FA. Expect "UPDATE 1"; ROLLBACK otherwise.
UPDATE users
   SET totp_secret          = NULL,
       totp_enrolled_at     = NULL,
       totp_recovery_hashes = NULL,
       totp_last_step       = NULL,
       totp_reenroll_until  = NULL,
       totp_pending_secret  = NULL,
       totp_pending_expires = NULL,
       totp_pending_recovery = NULL
 WHERE id = '<USER_ID>';

-- 3. Sign them out everywhere (the next sign-in sets 2FA up again).
DELETE FROM user_sessions WHERE user_id = '<USER_ID>';
DELETE FROM totp_pending_logins WHERE user_id = '<USER_ID>';
DELETE FROM totp_attempts WHERE user_id = '<USER_ID>';

-- 4. Audit row — the same resource/action the in-app Reset 2FA writes, with
--    source 'break-glass' so it can be told apart.
INSERT INTO audit_events (
  id, actor_user_id, actor_user_name, actor_role,
  resource, resource_id, action,
  before_json, after_json, source, ip_address, user_agent, ts
) VALUES (
  'aud-' || substr(md5(random()::text), 1, 12), NULL, '<OPERATOR_NAME>', 'DATABASE',
  'auth-totp', '<USER_ID>', 'totp.admin-reset',
  NULL, json_build_object('reason', '<REASON>', 'method', 'break-glass-sql')::text,
  'break-glass', NULL, NULL, NOW()
);

COMMIT;
```

The `totp_*` tables and columns are created by migration `0265_totp_hardening.sql`, or at runtime by `ensureTotpGuardSchema`. If one of them does not exist yet, drop that line.

## Afterwards

- The person signs in with their password. A Super Admin, Admin or Finance account then gets a setup-only session: it can only set 2FA up again. That setup asks for the password again and ends with new recovery codes.
- Rotate the database credential you used if it was shared for this.
- Check the audit row: `SELECT * FROM audit_events WHERE source = 'break-glass' ORDER BY ts DESC LIMIT 5;`.
