#!/usr/bin/env bash
#
# record-versions.sh — verify roster migration/version policy.
#
# Uses only a disposable run-record directory. Resolves pi-fleet from this
# package's bin/ regardless of install location.

set -uo pipefail

PKG_DIR="${PI_FLEET_PKG_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PI_FLEET="$PKG_DIR/bin/pi-fleet"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pi-fleet-record-versions.XXXXXX")"
trap 'rm -rf -- "$TMP"' EXIT

write_record() {
  local name="$1" version="$2"
  printf '{%s"source":"proof","id":"%s","agent":"worker","status":"succeeded","startedAt":1,"finishedAt":2,"prompt":"%s","sessionFile":"/tmp/%s.jsonl","error":null}\n' \
    "$version" "$name" "$name" "$name" > "$TMP/$name.json"
}

write_record legacy ""
write_record v1 '"version":1,'
write_record null '"version":null,'
write_record zero '"version":0,'
write_record string '"version":"1",'
write_record v2 '"version":2,'
printf '{"version":1,"source":"proof","id":"invalid-v1","agent":"worker","status":"succeeded","startedAt":1,"finishedAt":null,"prompt":"invalid-v1","sessionFile":"/tmp/invalid-v1.jsonl","error":"unexpected"}\n' > "$TMP/invalid-v1.json"
printf 'null\n' > "$TMP/null-json.json"
printf '[]\n' > "$TMP/array-json.json"

output="$(PI_FLEET_RUNS_DIR="$TMP" "$PI_FLEET" --list)"
printf '%s' "$output" | grep -Fq '/tmp/legacy.jsonl' || { printf 'FAIL: roster omitted legacy record\n' >&2; exit 1; }
printf '%s' "$output" | grep -Fq '/tmp/v1.jsonl' || { printf 'FAIL: roster omitted explicit v1\n' >&2; exit 1; }
for invalid in null zero string v2 invalid-v1; do
  if printf '%s' "$output" | grep -Fq "/tmp/$invalid.jsonl"; then
    printf 'FAIL: roster accepted invalid %s record\n' "$invalid" >&2
    exit 1
  fi
done
printf 'PASS: pi-fleet accepts legacy/valid-v1 and rejects null/unknown/invalid-v1 records\n'