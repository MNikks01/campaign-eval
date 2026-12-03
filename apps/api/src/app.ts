import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { healthRoutes } from "./modules/health/routes.js";
import { PromptRepository } from "./modules/prompts/repository.js";
import { promptRoutes } from "./modules/prompts/routes.js";
import { RubricRepository } from "./modules/rubrics/repository.js";
import { rubricRoutes } from "./modules/rubrics/routes.js";
import { RunRepository } from "./modules/runs/repository.js";
import { runRoutes } from "./modules/runs/routes.js";
import { RunService } from "./modules/runs/service.js";

export interface AppDeps {
  config: Pick<
    Config,
    "LOG_LEVEL" | "RATE_LIMIT_PER_MINUTE" | "RUN_RATE_LIMIT_PER_MINUTE" | "TRUST_PROXY" | "CORS_ORIGINS" | "MAX_CASES_PER_PROMPT"
  >;
  pool: pg.Pool;
  /** True when an Anthropic key is set: runs can generate copy and the LLM judge is on. */
  llmEnabled: boolean;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, llmEnabled, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const idem = idempotency(pool);
  const prompts = new PromptRepository(pool, config.MAX_CASES_PER_PROMPT);
  const rubrics = new RubricRepository(pool);
  const runs = new RunRepository(pool);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  // A run with submitted copy carries up to one ad or email per case.
  app.use(express.json({ limit: "2mb" }));
  app.use(promptRoutes({ repo: prompts, authenticate, idempotency: idem }));
  app.use(rubricRoutes({ repo: rubrics, authenticate, idempotency: idem }));
  app.use(
    runRoutes({
      repo: runs,
      prompts,
      service: new RunService(prompts, rubrics, runs, llmEnabled),
      authenticate,
      idempotency: idem,
      runLimit: perMinute(config.RUN_RATE_LIMIT_PER_MINUTE, (_req, res) => `key:${res.locals.apiKeyId}`),
    }),
  );
  return finish(app);
}
