#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key) the main flow end to end without a model key:
# register a prompt with two versions and golden cases, build a rubric of rule criteria, score submitted copy for v1
# (with an idempotent retry), then gate v2 against it with scripts/eval-gate.sh.
# Usage: scripts/smoke.sh <base-url> [api-key]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key]}"
KEY="${2:-}"
DIR="$(cd "$(dirname "$0")" && pwd)"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
field() { sed -n "s/.*\"$1\":\([0-9][0-9]*\).*/\1/p"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  post() { curl -sf -X POST "$BASE$1" "${AUTH[@]}" "${@:3}" -d "$2"; }
  PROMPT=$(post /v1/prompts "{\"name\":\"smoke-$RANDOM$RANDOM\"}" | field id)
  [ -n "$PROMPT" ] || fail "create prompt"
  V1=$(post "/v1/prompts/$PROMPT/versions" '{"template":"Ad for {{product}}","model":"claude-opus-5-5","notes":"v1"}' | field id)
  V2=$(post "/v1/prompts/$PROMPT/versions" '{"template":"Ad for {{product}}, ending with a demo CTA","model":"claude-opus-5-5"}' | field id)
  post "/v1/prompts/$PROMPT/cases" '{"cases":[{"name":"a","vars":{"product":"Ledgerly"}},{"name":"b","vars":{"product":"Shipfast"}}]}' \
    | grep -q '"added":2' || fail "add cases"
  RUBRIC=$(post /v1/rubrics '{"name":"smoke","passThreshold":0.5,"criteria":[
    {"id":"no-guarantees","kind":"banned_phrases","phrases":["guaranteed"],"blocking":true},
    {"id":"cta","kind":"required_phrases","phrases":["book a demo"]}]}' | field id)
  [ -n "$RUBRIC" ] || fail "create rubric"
  CASES=$(curl -sf "$BASE/v1/prompts/$PROMPT/cases" "${AUTH[@]}" | grep -o '"id":[0-9]*' | cut -d: -f2)
  A=$(echo "$CASES" | sed -n 1p); B=$(echo "$CASES" | sed -n 2p)

  # v1: one case breaks the blocking rule.
  BODY="{\"promptVersionId\":$V1,\"rubricId\":$RUBRIC,\"outputs\":[{\"caseId\":$A,\"text\":\"Ledgerly. Book a demo.\"},{\"caseId\":$B,\"text\":\"Shipfast: results guaranteed.\"}]}"
  IDEM="smoke-$RANDOM-$RANDOM"
  RUN=$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | field id)
  [ -n "$RUN" ] || fail "start run"
  [ "$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | field id)" = "$RUN" ] || fail "idempotent retry started a second run"
  for _ in $(seq 1 60); do
    curl -sf "$BASE/v1/runs/$RUN" "${AUTH[@]}" | grep -q '"status":"done"' && break
    sleep 1
  done
  REPORT=$(curl -sf "$BASE/v1/runs/$RUN" "${AUTH[@]}")
  echo "$REPORT" | grep -q '"passRate":0.5' || fail "run $RUN scored wrong: $REPORT"
  curl -sf "$BASE/v1/runs/$RUN/gate" "${AUTH[@]}" | grep -q '"status":"fail"' || fail "gate should fail run $RUN"

  # v2 fixes it; the CI gate script must pass it against v1.
  TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT
  echo "{\"promptVersionId\":$V2,\"rubricId\":$RUBRIC,\"baselineRunId\":$RUN,\"outputs\":[{\"caseId\":$A,\"text\":\"Ledgerly. Book a demo.\"},{\"caseId\":$B,\"text\":\"Shipfast ships faster. Book a demo.\"}]}" > "$TMP"
  EVAL_GATE_TIMEOUT=60 "$DIR/eval-gate.sh" "$BASE" "$KEY" "$TMP" || fail "eval-gate did not pass the fixed version"
fi
echo "smoke ok: $BASE"
