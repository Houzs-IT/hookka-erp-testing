#!/usr/bin/env bash
# Keeps one encrypted copy of tonight's database dump OUTSIDE the database's
# own project: a private Cloudflare R2 bucket that holds backups only.
#
#   BACKUP_PUBKEY=<base64 of an RSA public key PEM> \
#   BACKUP_R2_ACCOUNT_ID=... BACKUP_R2_ACCESS_KEY_ID=... \
#   BACKUP_R2_SECRET_ACCESS_KEY=... BACKUP_R2_BUCKET=... \
#     scripts/backup-offsite.sh <folder>
#
# <folder> holds the dump and, beside it, manifest.tsv (every table's row count
# at the moment of the dump) and extensions.txt. The folder is packed, encrypted
# with a one-time AES-256 key, and that key is wrapped with the public key
# (RSA-OAEP, SHA-256). Only the matching private key opens it; the bucket's
# credentials alone read nothing. Both files are uploaded under
# hookka-erp/<date>/, then downloaded again and compared byte for byte: a copy
# that cannot be read back is not a backup.
#
# This repository is public. Prints names and sizes only, never a row.
set -euo pipefail
dir="${1:?name the folder holding the dump}"
for v in BACKUP_PUBKEY BACKUP_R2_ACCOUNT_ID BACKUP_R2_ACCESS_KEY_ID BACKUP_R2_SECRET_ACCESS_KEY BACKUP_R2_BUCKET; do
  [ -n "${!v:-}" ] || { echo "::error::$v is not set, no off-site copy was stored"; exit 1; }
done
shopt -s nullglob
dumps=("$dir"/*.dump)
[ "${#dumps[@]}" -eq 1 ] && [ -s "${dumps[0]}" ] || { echo "::error::expected one dump in $dir, no off-site copy was stored"; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
echo "$BACKUP_PUBKEY" | base64 -d > "$work/recipient.pem"
bits=$(openssl pkey -pubin -in "$work/recipient.pem" -noout -text | sed -n 's/.*(\([0-9]*\) bit).*/\1/p' | head -1)
if [ -z "$bits" ] || [ "$bits" -lt 2048 ]; then
  echo "::error::BACKUP_PUBKEY must be an RSA public key of at least 2048 bits, no off-site copy was stored"; exit 1
fi

stamp="$(date -u +%Y-%m-%dT%H%MZ)"
name="hookka-erp-$stamp"
tar czf "$work/plain.tgz" -C "$(dirname "$dir")" "$(basename "$dir")"
openssl rand 32 > "$work/data.key"
openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:"$work/data.key" -in "$work/plain.tgz" -out "$work/$name.tgz.enc"
openssl pkeyutl -encrypt -pubin -inkey "$work/recipient.pem" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 \
  -in "$work/data.key" -out "$work/$name.key.enc"
rm -f "$work/data.key" "$work/plain.tgz"

export AWS_ACCESS_KEY_ID="$BACKUP_R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$BACKUP_R2_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION=auto
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
endpoint="https://${BACKUP_R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
prefix="hookka-erp/${stamp:0:10}"
for f in "$work/$name.tgz.enc" "$work/$name.key.enc"; do
  aws s3 cp "$f" "s3://${BACKUP_R2_BUCKET}/${prefix}/$(basename "$f")" --endpoint-url "$endpoint" --only-show-errors
done
for f in "$work/$name.tgz.enc" "$work/$name.key.enc"; do
  aws s3 cp "s3://${BACKUP_R2_BUCKET}/${prefix}/$(basename "$f")" "$work/read-back" --endpoint-url "$endpoint" --only-show-errors
  if ! cmp -s "$f" "$work/read-back"; then
    echo "::error::$(basename "$f") does not read back from R2 the way it was sent, so this is not a backup"; exit 1
  fi
  echo "stored and read back the same: ${prefix}/$(basename "$f") ($(wc -c < "$f" | tr -d ' ') bytes)"
  rm -f "$work/read-back"
done
echo "::notice::off-site copy stored: ${prefix}/ (2 encrypted files)"
if [ ! -s "$dir/manifest.tsv" ]; then
  echo "::error::the off-site copy was stored WITHOUT row counts (manifest.tsv), so the restore drill cannot check it"; exit 1
fi
