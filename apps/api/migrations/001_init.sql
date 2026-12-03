CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- A prompt that writes campaign copy (an ad, an email); its versions are immutable once registered.
CREATE TABLE prompts (
  id          bigserial PRIMARY KEY,
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, name)
);
CREATE INDEX prompts_owner_idx ON prompts (api_key_id, id DESC);

CREATE TABLE prompt_versions (
  id          bigserial PRIMARY KEY,
  prompt_id   bigint NOT NULL REFERENCES prompts(id),
  version     int NOT NULL,
  template    text NOT NULL,
  model       text NOT NULL,
  notes       text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (prompt_id, version)
);

-- The golden set: inputs every version of a prompt is run on.
CREATE TABLE cases (
  id          bigserial PRIMARY KEY,
  prompt_id   bigint NOT NULL REFERENCES prompts(id),
  name        text NOT NULL,
  vars        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (prompt_id, name)
);
CREATE INDEX cases_prompt_idx ON cases (prompt_id, id);

-- Rubrics are immutable: editing one means creating a new one, so old runs keep the rules they were scored with.
CREATE TABLE rubrics (
  id              bigserial PRIMARY KEY,
  api_key_id      bigint NOT NULL REFERENCES api_keys(id),
  name            text NOT NULL,
  criteria        jsonb NOT NULL,
  pass_threshold  real NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rubrics_owner_idx ON rubrics (api_key_id, id DESC);

CREATE TABLE runs (
  id                 bigserial PRIMARY KEY,
  api_key_id         bigint NOT NULL REFERENCES api_keys(id),
  prompt_id          bigint NOT NULL REFERENCES prompts(id),
  prompt_version_id  bigint NOT NULL REFERENCES prompt_versions(id),
  rubric_id          bigint NOT NULL REFERENCES rubrics(id),
  baseline_run_id    bigint REFERENCES runs(id),
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);
CREATE INDEX runs_prompt_idx ON runs (prompt_id, id DESC);

-- One job per case: generate the copy (unless submitted), check rules, ask the judge, compare with the baseline.
CREATE TABLE run_items (
  id            bigserial PRIMARY KEY,
  run_id        bigint NOT NULL REFERENCES runs(id),
  case_id       bigint NOT NULL REFERENCES cases(id),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  run_after     timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz,
  submitted     boolean NOT NULL,
  output        text,
  results       jsonb,
  score         real,
  passed        boolean,
  pairwise      jsonb,
  error         text,
  latency_ms    int,
  finished_at   timestamptz,
  UNIQUE (run_id, case_id)
);
CREATE INDEX run_items_ready_idx ON run_items (run_after, id) WHERE status = 'queued';
CREATE INDEX run_items_stale_idx ON run_items (locked_until) WHERE status = 'running';
