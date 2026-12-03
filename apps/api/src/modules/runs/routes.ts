import { Router, type RequestHandler } from "express";
import { IdParams, PageQuery } from "../../lib/params.js";
import type { PromptRepository } from "../prompts/repository.js";
import { diffRuns, gate, summarize } from "./report.js";
import type { Run, RunRepository } from "./repository.js";
import { GateQuery, NewRun } from "./schemas.js";
import type { RunService } from "./service.js";

export interface RunRouteDeps {
  repo: RunRepository;
  prompts: PromptRepository;
  service: RunService;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  /** Per-key limit on starting runs, since each case may cost several model calls. */
  runLimit: RequestHandler;
}

/** Batch judge runs, their diff against a baseline run, and the CI gate. */
export function runRoutes(deps: RunRouteDeps): Router {
  const { repo } = deps;
  const router = Router();

  const load = async (owner: number, rawId: unknown): Promise<Run | undefined> => {
    const params = IdParams.safeParse({ id: rawId });
    return params.success ? repo.get(owner, params.data.id) : undefined;
  };
  const diffFor = async (run: Run, items: Awaited<ReturnType<RunRepository["items"]>>) =>
    run.baselineRunId === null ? null : diffRuns(await repo.items(run.baselineRunId), items);

  router.post("/v1/runs", deps.authenticate, deps.runLimit, deps.idempotency, async (req, res) => {
    const started = await deps.service.start(res.locals.apiKeyId!, NewRun.parse(req.body));
    if ("error" in started) return void res.status(400).json({ error: started.error });
    res.status(202).json({ ...started, status: "queued" });
  });

  router.get("/v1/prompts/:id/runs", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const prompt = params.success ? await deps.prompts.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!prompt) return void res.status(404).json({ error: "Not found" });
    const page = PageQuery.parse(req.query);
    res.json({ ...page, runs: await repo.listByPrompt(prompt.id, page) });
  });

  router.get("/v1/runs/:id", deps.authenticate, async (req, res) => {
    const run = await load(res.locals.apiKeyId!, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    res.json({ ...run, summary: summarize(await repo.items(run.id), run.criteria) });
  });

  router.get("/v1/runs/:id/items", deps.authenticate, async (req, res) => {
    const run = await load(res.locals.apiKeyId!, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    const page = PageQuery.parse(req.query);
    res.json({ ...page, items: await repo.items(run.id, page) });
  });

  router.get("/v1/runs/:id/diff", deps.authenticate, async (req, res) => {
    const run = await load(res.locals.apiKeyId!, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    if (run.baselineRunId === null) return void res.status(400).json({ error: "This run has no baseline to diff against" });
    res.json({ runId: run.id, baselineRunId: run.baselineRunId, cases: await diffFor(run, await repo.items(run.id)) });
  });

  // Always 200 once the run exists: CI reads `status` (pending, pass or fail) and the reasons.
  router.get("/v1/runs/:id/gate", deps.authenticate, async (req, res) => {
    const run = await load(res.locals.apiKeyId!, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    const items = await repo.items(run.id);
    res.json({ runId: run.id, ...gate(summarize(items, run.criteria), await diffFor(run, items), GateQuery.parse(req.query)) });
  });

  return router;
}
