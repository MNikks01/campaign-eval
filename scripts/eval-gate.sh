#!/usr/bin/env bash
# Launch gate for CI: starts a run, waits for it, and fails the build unless the run passes the gate.
# Usage: scripts/eval-gate.sh <base-url> <api-key> <run.json> [gate-query]
#   run.json    the POST /v1/runs body, e.g. {"promptVersionId":7,"rubricId":2,"baselineRunId":41}
#   gate-query  optional thresholds, e.g. "minPassRate=0.95&maxRegressions=0"
# Exit codes: 0 pass, 1 fail, 2 could not start or timed out (EVAL_GATE_TIMEOUT seconds, default 900).
set -euo pipefail
BASE="${1:?usage: eval-gate.sh <base-url> <api-key> <run.json> [gate-query]}"
KEY="${2:?api key required}"
BODY_FILE="${3:?run.json required}"
QUERY="${4:-}"
AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")

START=$(curl -s -X POST "$BASE/v1/runs" "${AUTH[@]}" --data-binary "@$BODY_FILE")
RUN=$(echo "$START" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
[ -n "$RUN" ] || { echo "eval-gate: could not start the run: $START" >&2; exit 2; }
echo "eval-gate: run $RUN started, waiting for $BASE/v1/runs/$RUN"

DEADLINE=$(( $(date +%s) + ${EVAL_GATE_TIMEOUT:-900} ))
while :; do
  GATE=$(curl -sf "$BASE/v1/runs/$RUN/gate?$QUERY" "${AUTH[@]}" || true)
  case "$GATE" in
    *'"status":"pass"'*) echo "eval-gate: PASS run $RUN"; exit 0 ;;
    *'"status":"fail"'*) echo "eval-gate: FAIL run $RUN $GATE" >&2; exit 1 ;;
  esac
  [ "$(date +%s)" -lt "$DEADLINE" ] || { echo "eval-gate: run $RUN did not finish in time" >&2; exit 2; }
  sleep 2
done
