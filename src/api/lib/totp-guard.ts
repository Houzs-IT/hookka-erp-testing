// ---------------------------------------------------------------------------
// totp-guard.ts — a two-step code works once, on every route that accepts one.
//
// A 6-digit code is accepted only if its 30-second step is newer than the last
// one accepted for that person. A recovery code is removed by a compare-and-swap
// on the stored list. Both are single statements, so two requests carrying the
// same code cannot both pass. A statement that cannot run THROWS; callers refuse.
//
// users.totp_last_step is self-applied (migrations do not run on deploy).
// ---------------------------------------------------------------------------
import { memoizeSelfApply, runSelfApply } from "./self-apply";
import { verifyRecoveryCode, _internals } from "./totp";

let ddlPromise: Promise<void> | null = null;

function ensureTotpStepColumn(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => ddlPromise,
    (p) => {
      ddlPromise = p;
    },
    () => runSelfApply(db, "totp-guard", ["ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT"]),
  );
}

async function matchTotpStep(secretBase32: string, code: string, nowMs: number): Promise<number | null> {
  let secret: Uint8Array;
  try {
    secret = _internals.base32Decode(secretBase32);
  } catch {
    return null;
  }
  const step = Math.floor(nowMs / 1000 / 30);
  let found: number | null = null;
  for (let w = -1; w <= 1; w++) {
    const candidate = await _internals.hotp(secret, step + w, 6);
    let diff = 0;
    for (let i = 0; i < 6; i++) diff |= candidate.charCodeAt(i) ^ code.charCodeAt(i);
    if (diff === 0 && found === null) found = step + w;
  }
  return found;
}

export type SecondFactorResult = "ok" | "wrong" | "used";

export async function useSecondFactor(
  db: D1Database,
  user: { id: string; totpSecret?: string | null; totpRecoveryHashes?: string | null },
  code: string,
  nowMs: number = Date.now(),
): Promise<SecondFactorResult> {
  const trimmed = String(code ?? "").trim().toUpperCase();
  if (!trimmed || !user.totpSecret) return "wrong";

  if (/^\d{6}$/.test(trimmed)) {
    const step = await matchTotpStep(user.totpSecret, trimmed, nowMs);
    if (step === null) return "wrong";
    await ensureTotpStepColumn(db);
    const row = await db
      .prepare(
        `UPDATE users SET totp_last_step = ?
          WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)
          RETURNING id`,
      )
      .bind(step, user.id, step)
      .first();
    return row ? "ok" : "used";
  }

  const raw = user.totpRecoveryHashes;
  if (!raw) return "wrong";
  const hashes = JSON.parse(raw) as string[];
  const idx = await verifyRecoveryCode(user.id, trimmed, hashes);
  if (idx < 0) return "wrong";
  const row = await db
    .prepare("UPDATE users SET totpRecoveryHashes = ? WHERE id = ? AND totpRecoveryHashes = ? RETURNING id")
    .bind(JSON.stringify(hashes.filter((_, i) => i !== idx)), user.id, raw)
    .first();
  return row ? "ok" : "used";
}
