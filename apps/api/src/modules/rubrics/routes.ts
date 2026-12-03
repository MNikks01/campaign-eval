import { Router, type RequestHandler } from "express";
import { IdParams, PageQuery } from "../../lib/params.js";
import type { RubricRepository } from "./repository.js";
import { NewRubric } from "./schemas.js";

/** Rubrics are immutable: there is create and read, and a change is a new rubric. */
export function rubricRoutes({
  repo,
  authenticate,
  idempotency,
}: {
  repo: RubricRepository;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
}): Router {
  const router = Router();

  router.post("/v1/rubrics", authenticate, idempotency, async (req, res) => {
    res.status(201).json(await repo.create(res.locals.apiKeyId!, NewRubric.parse(req.body)));
  });

  router.get("/v1/rubrics", authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, rubrics: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/rubrics/:id", authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const rubric = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!rubric) return void res.status(404).json({ error: "Not found" });
    res.json(rubric);
  });

  return router;
}
