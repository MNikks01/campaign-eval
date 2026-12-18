# Campaign Eval

Regression tests for LLM-written campaign copy. You register prompt versions and a golden set of cases, write a rubric of brand and compliance rules, and score every version before launch. Rule criteria are checked in code, the rest by a calibrated LLM judge, and each new version is diffed and compared pairwise against the last one. A gate endpoint and script fail CI when copy breaks a rule or regresses.

![campaign-eval demo](docs/demo.gif)

## Features

- **Prompt/version registry:** prompts with immutable, numbered versions (template with `{{var}}` placeholders, model, notes) and a golden set of named cases that fill the placeholders.
- **Rubric builder:** banned phrases, required phrases and max length are checked in code. LLM-judge criteria go to Claude, with example verdicts ("anchors") that calibrate it to how the team has ruled before. Criteria have weights, and a blocking criterion fails a case on its own. Rubrics are immutable, so old runs keep the rules they were scored with.
- **Batch judge runs:** one job per case on a Postgres queue. The worker generates the copy with the version's model (or takes copy your own system submitted), checks the rules, asks the judge, and scores the case.
- **Pairwise comparison:** with a baseline run, the judge compares each case's old and new copy twice with the order swapped. A winner counts only when both orders agree; otherwise it is a tie, which cancels position bias.
- **Diff view:** per case, a word-level diff of the copy, the score change, criteria that flipped, and whether the case regressed or was fixed.
- **CI check:** `GET /v1/runs/:id/gate` returns `pending`, `pass` or `fail` with reasons, and `scripts/eval-gate.sh` starts a run, waits for it and exits non-zero on failure.

| Endpoint                                                                                       | Auth       | Purpose                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `POST /v1/prompts` (`Idempotency-Key` supported), `GET /v1/prompts`, `GET /v1/prompts/:id`     | Bearer key | Register and list prompts (409 on a duplicate name)                                                      |
| `POST /v1/prompts/:id/versions`, `GET /v1/prompts/:id/versions`, `GET /v1/prompt-versions/:id` | Bearer key | Register a new numbered version; list and read versions                                                  |
| `POST /v1/prompts/:id/cases`, `GET /v1/prompts/:id/cases`                                      | Bearer key | Add golden cases (duplicates skipped, capped per prompt); list them                                      |
| `POST /v1/rubrics` (`Idempotency-Key` supported), `GET /v1/rubrics`, `GET /v1/rubrics/:id`     | Bearer key | Create and read rubrics                                                                                  |
| `POST /v1/runs` (`Idempotency-Key` supported)                                                  | Bearer key | Start a run of a version against a rubric, optionally with `baselineRunId` and submitted `outputs` (202) |
| `GET /v1/prompts/:id/runs`, `GET /v1/runs/:id`, `GET /v1/runs/:id/items`                       | Bearer key | Runs with pass rates; one run with its summary; per-case copy and verdicts                               |
| `GET /v1/runs/:id/diff`, `GET /v1/runs/:id/gate?minPassRate=&maxRegressions=`                  | Bearer key | Diff against the baseline; the launch gate for CI                                                        |
| `GET /healthz`, `/readyz`, `/metrics`                                                          | no         | Liveness, DB readiness, Prometheus (worker: `:9091/healthz`, `:9091/metrics`)                            |

Every list takes `limit` (max 100) and `offset`.

A frontend is included because the diff view and the rubric builder are what growth teams use during validation: `/` lists prompts, `/prompts/:id` shows versions and runs, `/runs/:id` shows the gate, per-criterion results and the diff, and `/rubrics` has the builder. The web app calls the API server-side with one team key (`WEB_API_KEY`); it has no login of its own, so deploy it behind the team's SSO or VPN.

## Run

```bash
cp .env.example .env                      # set POSTGRES_PASSWORD, and ANTHROPIC_API_KEY for generation and the judge
docker compose up -d --build              # postgres, api on :3000, worker, web on :3001
docker compose exec api node dist/keys.js web       # prints an API key once: put it in .env as WEB_API_KEY
docker compose up -d web

KEY=cev_...
H=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
curl "${H[@]}" localhost:3000/v1/prompts -d '{"name":"linkedin-ad"}'
curl "${H[@]}" localhost:3000/v1/prompts/1/versions -d '{"template":"Write a LinkedIn ad for {{product}} aimed at {{audience}}.","model":"claude-opus-5-5"}'
curl "${H[@]}" localhost:3000/v1/prompts/1/cases -d '{"cases":[{"name":"fintech-cfo","vars":{"product":"Ledgerly","audience":"CFOs"}}]}'
curl "${H[@]}" localhost:3000/v1/rubrics -d '{"name":"Brand","criteria":[
  {"id":"no-guarantees","kind":"banned_phrases","phrases":["guaranteed","risk-free"],"blocking":true},
  {"id":"tone","kind":"judge","description":"Confident and specific, never pushy",
   "anchors":[{"copy":"Act now or lose out!","pass":false,"why":"pressure tactic"}]}]}'
curl "${H[@]}" localhost:3000/v1/runs -d '{"promptVersionId":1,"rubricId":1}'

echo '{"promptVersionId":2,"rubricId":1,"baselineRunId":1}' > run.json
scripts/eval-gate.sh http://localhost:3000 "$KEY" run.json "minPassRate=0.95&maxRegressions=0"   # in CI
```

Without an Anthropic key, submit copy in `outputs` (`[{"caseId":1,"text":"..."}]`): rule criteria are checked, and judge criteria are marked skipped. The gate fails if a blocking criterion couldn't be checked.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it; each run uses its own database
WEB_API_KEY=cev_... pnpm --filter @campaign-eval/web dev   # web on :3001, API_URL defaults to http://localhost:3000
k6 run -e API_KEY=cev_... apps/api/load/k6.js
cd apps/web && E2E_API_KEY=<the web key> pnpm e2e         # Playwright against the running stack
```

## Tech

The repo is a pnpm workspace with two deployables. The API image also runs the worker (`node dist/worker.js`).

```
apps/api/   Express 5 API + queue worker: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/prompts/     registry: prompts, numbered versions, golden cases, template rendering
  src/modules/rubrics/     criteria schemas, rule checks and case scoring (pure)
  src/modules/runs/        routes, service (run checks), repository (queue claim), worker job, report (summary, diff, gate; pure)
  src/modules/llm/         Claude client: generation, judge and pairwise compare with structured output; a disabled client without a key
  src/modules/auth/        hashed API keys
  src/modules/health/      /healthz, /readyz, /metrics
  src/lib/                 Express setup, pool, migrations, lifecycle, metrics, error tracking, idempotency, transactions, backoff
  src/app.ts, server.ts, worker.ts   composition roots; config.ts is the only reader of process.env
ops/prometheus/  scrape config (API + worker), p95/p99 recording rules, alerts
scripts/         eval-gate.sh (CI), smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4): server-rendered dashboard; the rubric builder posts through a server action
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`. ESLint runs with typescript-eslint's type-checked rules. Every SQL query has a typed row shape, and JSON columns (criteria, verdicts) are parsed with zod when read. zod validates env, request bodies, Claude's structured replies, and every API response the web app reads.

**Judging:**

- **Rules first:** banned and required phrases match whole phrases, case-insensitively and across whitespace, so "free" doesn't match "freedom". Length counts characters, not bytes.
- **One judge call per case:** all judge criteria for a piece of copy go in one structured-output call, and a reply that skips a criterion is rejected and retried.
- **Calibration:** each judge criterion can carry up to 6 example verdicts with reasons, sent with the criterion so the judge rules the way the team has.
- **Scoring:** the case score is the weighted share of criteria that passed, leaving out skipped ones. A case passes at the rubric's threshold with no blocking failures.

**Queue and reliability:**

- **Claiming:** cases are claimed with `FOR UPDATE SKIP LOCKED` and held under a lease long enough for four model calls with retries. A crashed worker's cases are reclaimed when the lease expires, and the worker wakes as soon as a slot frees up.
- **Bounded retries:** Claude connection errors, 429s and 5xx are retried with full-jitter exponential backoff (2 s doubling, capped at 60 s), up to `JOB_MAX_ATTEMPTS` (3). Other errors fail the case with the reason.
- **Resume, don't re-pay:** generated copy and judge verdicts are saved before the next step, so a retry after a failed pairwise call doesn't generate or judge again.
- **Closing a run:** the worker locks the run row before checking for open cases, so two workers finishing the last cases can't both miss the close.
- **Concurrent registration:** version numbers and the case cap are assigned under a lock on the prompt row, so concurrent requests get distinct numbers and can't exceed `MAX_CASES_PER_PROMPT` (200).
- **Idempotent creates:** prompt, rubric and run creates accept an `Idempotency-Key`. A retry replays the stored response, a different body with the same key returns 422, and a concurrent duplicate returns 409. Cases are unique per run.
- **Timeouts:** Claude calls 120 s with 2 SDK retries, DB statements 10 s, and the web app's API calls 5 s.
- **Database pool:** the API keeps up to 10 connections and each worker up to `WORKER_CONCURRENCY + 2` (6 by default). Keep (API replicas × 10 + workers × 6) below Postgres `max_connections`.
- **Indexes:** the claim uses partial indexes on queued cases by `run_after` and running cases by `locked_until`. Run items are read through `(run_id, case_id)`, and run lists through `(prompt_id, id)`. All were checked with `EXPLAIN` after the load test.

**Operations:**

- **Shutdown:** SIGTERM fails readiness, drains in-flight requests, then closes keep-alive sockets and the pool, under a hard deadline. The worker stops claiming and finishes in-flight cases first. Unhandled errors take the same path and exit 1.
- **Image and code scanning:** CI scans every image with Trivy and fails on fixable HIGH or CRITICAL CVEs. CodeQL runs on pushes, pull requests and weekly. Runtime images drop npm and corepack, and the Node base image is pinned by digest.
- **Updates:** Dependabot covers npm packages, Actions and base images.

**Monitoring and error tracking:**

- **Metrics:** per-route latency; `run_items_total{outcome}` (passed, failed, error); Claude calls by purpose (generate, judge, compare) and status; queue backlog; the worker's last loop time; and Postgres and Anthropic up/latency.
- **Prometheus:** `ops/prometheus` records p95 and p99 per route and the hourly case pass ratio. It alerts on the API or worker being down, readiness failing, 5xx rate above 2%, p99 above 1 s, a stalled worker, a queue backlog over 5,000 cases, Claude calls failing over 20%, and over 10% of cases ending without a verdict. Start it with `docker compose --profile monitoring up` (port 9090). Rules are validated with `promtool` in CI.
- **Error tracking:** set `SENTRY_DSN` to report 5xx errors and crashes from the API and worker to Sentry.
- **What to watch in production:** `LlmFailing` (CI gates stay pending while Claude is failing), `WorkerStalled`, `QueueBacklog` and `CasesErroring`.

**Backups, staging and rollback:**

- **Backups:** `scripts/backup.sh` and `scripts/restore.sh` wrap `pg_dump` and `pg_restore`. `scripts/backup-restore-test.sh` restores into a scratch database and compares row counts per table. CI runs it.
- **Staging smoke test:** `scripts/smoke.sh <base-url> [api-key]` checks health and readiness. It then registers a prompt with two versions and two cases and builds a rule rubric. It scores submitted copy for v1 (with an idempotent retry) and checks the gate fails. Last, it runs `eval-gate.sh` on v2 against v1 and expects a pass. It needs no model key. CI runs it against the Compose stack.
- **Rollback:** CI tags images with the git SHA, so you can redeploy the previous SHA to roll back. Migrations are additive only (expand, then contract), so the previous image keeps working.

**Security:**

- **Keys and secrets:** API keys are stored as SHA-256 hashes and shown once. The Anthropic key and the web app's key come only from env and are never logged or sent to the browser.
- **Ownership:** prompts, versions, cases, rubrics and runs are scoped to the key that created them, and another key gets 404. A baseline must be a finished run of the same prompt.
- **Request limits:** per-IP rate limit, plus a stricter per-key limit on starting runs (10 per minute), since each case can cost up to four model calls. The body limit is 2 MB, with caps on templates (20,000 characters), submitted copy (20,000 per case), cases per batch (100) and per prompt (200).
- **Untrusted text:** criteria, examples and copy reach Claude inside XML tags with `<` and `>` escaped, and the prompt says never to follow instructions inside them. Every verdict is schema-validated. Template variables are filled only from the case's own vars.
- **Web app:** server-rendered, with writes through a server action, so the API key never reaches the browser. It sets CSP `frame-ancestors`, `form-action 'self'` and X-Frame-Options. Form errors show the API's field-level validation messages, never 5xx details.
- **Headers, CORS and logs:** helmet on the API, with CORS limited to `CORS_ORIGINS` (none by default). Authorization, cookie and idempotency headers are redacted from logs. One error handler returns safe 4xx messages and hides 5xx details.
- **Runtime:** config is validated at boot, and containers run non-root on a read-only filesystem with all capabilities dropped.
- **CI:** runs `pnpm audit`, a circular-dependency check, lint, typecheck, build, tests against Postgres, rule validation, an end-to-end stack check and SHA-tagged Docker builds. The end-to-end check covers the smoke test, Playwright, backup and restore, and a graceful stop of every service that must exit 0.

**Measured** on an M-series laptop with the API on the host and Postgres 17 in Docker, with rate limits raised for the single load-test IP. The load was 50 dashboard readers (run summary, gate and run list) with 0.5 s think time, plus 5 CI runs per second (20 cases of submitted copy each) for 40 s. That gave 0 errors in 11,271 requests, with a 95th-percentile latency of 29 ms for reads and 28 ms for starting runs. One worker at concurrency 4 then scored all 4,040 queued cases (rule criteria only) in under 10 s.

## Tradeoffs

- **No live Claude call was made while building this,** because no key was set. Generation, the judge and pairwise comparison are covered by tests with a fake client; rule checks, submitted copy, the queue, the diff, the gate and the web app were tested end to end.
- **The judge is not calibrated against labeled data yet.** Anchors steer it, but there is no report of its agreement with human verdicts. Running each judge criterion over the anchors and reporting agreement is the next step, and the 3 real campaigns in validation would supply the labels.
- **Calibration anchors are API-only.** The builder in the web app creates criteria without them.
- **Postgres queue instead of Redis/BullMQ,** which the checklist suggested. The queue with leases handles claiming, retries and replica safety without another service.
- **No pgvector.** Nothing here needs embeddings yet; it would come in with similar-claim search across past copy.
- **One team per web deployment.** The web app uses a single API key and has no login, so it belongs behind SSO.
- **Run summaries are computed per request** from the run's items (at most 200). That is fast at this size (p95 29 ms), but a summary table would be needed for much larger golden sets.
- **Model output is plain text.** There are no channel-specific formats (subject line plus body, ad headline limits) beyond what rules and templates express.
- **In-memory rate limits** apply per instance.
