import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import { transaction } from "../../lib/tx.js";
import type { Vars } from "../prompts/template.js";
import { Criterion, Verdict } from "../rubrics/schemas.js";
import type { ItemView, Winner } from "./report.js";

interface RunRow {
  id: string;
  prompt_id: string;
  prompt_version_id: string;
  version: number;
  model: string;
  rubric_id: string;
  rubric_name: string;
  criteria: unknown;
  pass_threshold: number;
  baseline_run_id: string | null;
  status: "queued" | "done";
  created_at: Date;
  finished_at: Date | null;
}
interface ListRow extends RunRow {
  cases: number;
  finished: number;
  passed: number;
}
interface ItemRow {
  id: string;
  case_id: string;
  case_name: string;
  status: ItemView["status"];
  submitted: boolean;
  output: string | null;
  results: unknown;
  score: number | null;
  passed: boolean | null;
  pairwise: { winner: Winner; reason: string } | null;
  error: string | null;
  latency_ms: number | null;
}
interface ClaimRow {
  id: string;
  run_id: string;
  attempts: number;
  submitted: boolean;
  output: string | null;
  results: unknown;
  template: string;
  model: string;
  vars: Vars;
  criteria: unknown;
  pass_threshold: number;
  baseline_output: string | null;
}

const RUN_COLUMNS = `r.id, r.prompt_id, r.prompt_version_id, v.version, v.model, r.rubric_id, b.name AS rubric_name, b.criteria,
  b.pass_threshold, r.baseline_run_id, r.status, r.created_at, r.finished_at`;
const RUN_JOINS = "FROM runs r JOIN prompt_versions v ON v.id = r.prompt_version_id JOIN rubrics b ON b.id = r.rubric_id";

const toRun = (r: RunRow) => ({
  id: Number(r.id),
  promptId: Number(r.prompt_id),
  promptVersionId: Number(r.prompt_version_id),
  version: r.version,
  model: r.model,
  rubricId: Number(r.rubric_id),
  rubricName: r.rubric_name,
  criteria: Criterion.array().parse(r.criteria),
  passThreshold: r.pass_threshold,
  baselineRunId: r.baseline_run_id === null ? null : Number(r.baseline_run_id),
  status: r.status,
  createdAt: r.created_at.toISOString(),
  finishedAt: r.finished_at?.toISOString() ?? null,
});
export type Run = ReturnType<typeof toRun>;

const verdicts = (v: unknown) => (v === null ? null : Verdict.array().parse(v));
const toItem = (r: ItemRow) => ({
  id: Number(r.id),
  caseId: Number(r.case_id),
  caseName: r.case_name,
  status: r.status,
  submitted: r.submitted,
  output: r.output,
  results: verdicts(r.results),
  score: r.score,
  passed: r.passed,
  pairwise: r.pairwise,
  error: r.error,
  latencyMs: r.latency_ms,
});

export interface ClaimedItem {
  id: number;
  runId: number;
  attempts: number;
  submitted: boolean;
  output: string | null;
  /** Verdicts saved by an earlier attempt, so a retry after a failed pairwise call does not pay for the judge again. */
  results: Verdict[] | null;
  template: string;
  model: string;
  vars: Vars;
  criteria: Criterion[];
  passThreshold: number;
  baselineOutput: string | null;
}

export class RunRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Creates the run and one queued item per case, in one transaction. */
  async create(
    owner: number,
    run: { promptId: number; promptVersionId: number; rubricId: number; baselineRunId: number | null },
    items: { caseId: number; output: string | null; submitted: boolean }[],
  ) {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO runs (api_key_id, prompt_id, prompt_version_id, rubric_id, baseline_run_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [owner, run.promptId, run.promptVersionId, run.rubricId, run.baselineRunId],
      );
      const id = Number(rows[0]!.id);
      await client.query(
        `INSERT INTO run_items (run_id, case_id, output, submitted)
         SELECT $1, i.case_id, i.output, i.submitted FROM jsonb_to_recordset($2::jsonb) AS i(case_id bigint, output text, submitted boolean)`,
        [id, JSON.stringify(items.map((i) => ({ case_id: i.caseId, output: i.output, submitted: i.submitted })))],
      );
      return id;
    });
  }

  async get(owner: number, id: number): Promise<Run | undefined> {
    const { rows } = await this.pool.query<RunRow>(`SELECT ${RUN_COLUMNS} ${RUN_JOINS} WHERE r.id = $1 AND r.api_key_id = $2`, [id, owner]);
    return rows[0] && toRun(rows[0]);
  }

  async listByPrompt(promptId: number, page: PageQuery) {
    const { rows } = await this.pool.query<ListRow>(
      `SELECT ${RUN_COLUMNS},
         (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id) AS cases,
         (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND i.status IN ('done', 'failed')) AS finished,
         (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND i.passed) AS passed
       ${RUN_JOINS} WHERE r.prompt_id = $1 ORDER BY r.id DESC LIMIT $2 OFFSET $3`,
      [promptId, page.limit, page.offset],
    );
    return rows.map((r) => {
      const { criteria: _criteria, ...run } = toRun(r);
      return { ...run, cases: r.cases, passed: r.passed, passRate: r.finished ? r.passed / r.finished : null };
    });
  }

  /** All items of a run (bounded by the per-prompt case cap), for summaries and diffs. */
  async items(runId: number, page: PageQuery = { limit: 10_000, offset: 0 }) {
    const { rows } = await this.pool.query<ItemRow>(
      `SELECT i.*, c.name AS case_name FROM run_items i JOIN cases c ON c.id = i.case_id
       WHERE i.run_id = $1 ORDER BY i.case_id LIMIT $2 OFFSET $3`,
      [runId, page.limit, page.offset],
    );
    return rows.map(toItem);
  }

  /** Leases due items, plus any whose lease expired (a worker died); SKIP LOCKED keeps workers from double-claiming. */
  async claim(limit: number, leaseMs: number): Promise<ClaimedItem[]> {
    const { rows } = await this.pool.query<ClaimRow>(
      `WITH due AS (
         SELECT id FROM run_items
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE run_items i SET status = 'running', attempts = i.attempts + 1, locked_until = now() + make_interval(secs => $2::float8 / 1000)
       FROM due, runs r, prompt_versions v, cases c, rubrics b
       WHERE i.id = due.id AND r.id = i.run_id AND v.id = r.prompt_version_id AND c.id = i.case_id AND b.id = r.rubric_id
       RETURNING i.id, i.run_id, i.attempts, i.submitted, i.output, i.results, v.template, v.model, c.vars, b.criteria, b.pass_threshold,
         (SELECT bi.output FROM run_items bi WHERE bi.run_id = r.baseline_run_id AND bi.case_id = i.case_id) AS baseline_output`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      runId: Number(r.run_id),
      attempts: r.attempts,
      submitted: r.submitted,
      output: r.output,
      results: verdicts(r.results),
      template: r.template,
      model: r.model,
      vars: r.vars,
      criteria: Criterion.array().parse(r.criteria),
      passThreshold: r.pass_threshold,
      baselineOutput: r.baseline_output,
    }));
  }

  async saveOutput(itemId: number, output: string, latencyMs: number) {
    await this.pool.query("UPDATE run_items SET output = $2, latency_ms = $3 WHERE id = $1 AND status = 'running'", [
      itemId,
      output,
      latencyMs,
    ]);
  }

  async saveResults(itemId: number, results: Verdict[]) {
    await this.pool.query("UPDATE run_items SET results = $2 WHERE id = $1 AND status = 'running'", [itemId, JSON.stringify(results)]);
  }

  async retry(itemId: number, delayMs: number, error: string) {
    await this.pool.query(
      `UPDATE run_items SET status = 'queued', locked_until = NULL, error = $3, run_after = now() + make_interval(secs => $2::float8 / 1000)
       WHERE id = $1 AND status = 'running'`,
      [itemId, delayMs, error],
    );
  }

  async complete(
    item: ClaimedItem,
    r: {
      results: Verdict[] | null;
      score: number | null;
      passed: boolean;
      pairwise: { winner: Winner; reason: string } | null;
      error: string | null;
    },
  ) {
    await this.finish(item, (client) =>
      client.query(
        `UPDATE run_items SET status = 'done', locked_until = NULL, results = $2, score = $3, passed = $4, pairwise = $5, error = $6, finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [item.id, r.results && JSON.stringify(r.results), r.score, r.passed, r.pairwise && JSON.stringify(r.pairwise), r.error],
      ),
    );
  }

  async fail(item: ClaimedItem, error: string) {
    await this.finish(item, (client) =>
      client.query(
        "UPDATE run_items SET status = 'failed', locked_until = NULL, passed = false, error = $2, finished_at = now() WHERE id = $1 AND status = 'running'",
        [item.id, error],
      ),
    );
  }

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM run_items WHERE status IN ('queued', 'running')");
    return rows[0]!.n;
  }

  /**
   * Records an item's final state and closes the run when it was the last one. The run row is locked first so two
   * workers finishing the last two items at once cannot both miss the other's update.
   */
  private async finish(item: ClaimedItem, update: (client: pg.PoolClient) => Promise<unknown>) {
    await transaction(this.pool, async (client) => {
      await client.query("SELECT 1 FROM runs WHERE id = $1 FOR UPDATE", [item.runId]);
      await update(client);
      await client.query(
        `UPDATE runs SET status = 'done', finished_at = now()
         WHERE id = $1 AND status = 'queued' AND NOT EXISTS (SELECT 1 FROM run_items WHERE run_id = $1 AND status IN ('queued', 'running'))`,
        [item.runId],
      );
    });
  }
}
