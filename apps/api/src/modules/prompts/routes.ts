import { Router, type RequestHandler } from "express";
import { IdParams, PageQuery } from "../../lib/params.js";
import type { PromptRepository } from "./repository.js";
import { NewCases, NewPrompt, NewVersion } from "./schemas.js";

export interface PromptRouteDeps {
  repo: PromptRepository;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
}

/** The prompt/version registry and golden cases, scoped to the caller's API key. */
export function promptRoutes({ repo, authenticate, idempotency }: PromptRouteDeps): Router {
  const router = Router();

  const owned: RequestHandler = async (req, res, next) => {
    const params = IdParams.safeParse(req.params);
    const prompt = params.success ? await repo.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!prompt) return void res.status(404).json({ error: "Not found" });
    res.locals.promptId = prompt.id;
    next();
  };

  router.post("/v1/prompts", authenticate, idempotency, async (req, res) => {
    const prompt = await repo.create(res.locals.apiKeyId!, NewPrompt.parse(req.body).name);
    if (!prompt) return void res.status(409).json({ error: "A prompt with this name already exists" });
    res.status(201).json(prompt);
  });

  router.get("/v1/prompts", authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, prompts: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/prompts/:id", authenticate, owned, async (_req, res) => {
    res.json(await repo.get(res.locals.apiKeyId!, res.locals.promptId!));
  });

  router.post("/v1/prompts/:id/versions", authenticate, owned, async (req, res) => {
    res.status(201).json(await repo.addVersion(res.locals.promptId!, NewVersion.parse(req.body)));
  });

  router.get("/v1/prompts/:id/versions", authenticate, owned, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, versions: await repo.versions(res.locals.promptId!, page) });
  });

  router.get("/v1/prompt-versions/:id", authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const version = params.success ? await repo.getVersion(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!version) return void res.status(404).json({ error: "Not found" });
    res.json(version);
  });

  // Cases whose name is already in the set are skipped; `full` says the per-prompt cap cut the batch short.
  router.post("/v1/prompts/:id/cases", authenticate, owned, async (req, res) => {
    const { cases } = NewCases.parse(req.body);
    res.status(201).json(await repo.addCases(res.locals.promptId!, cases));
  });

  router.get("/v1/prompts/:id/cases", authenticate, owned, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, cases: await repo.listCases(res.locals.promptId!, page) });
  });

  return router;
}
