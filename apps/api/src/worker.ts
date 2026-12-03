import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeLlm, noLlm } from "./modules/llm/claude.js";
import { RunRepository } from "./modules/runs/repository.js";
import { processItem } from "./modules/runs/worker.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(
  { ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, config.WORKER_CONCURRENCY + 2) },
  log,
  "campaign-eval-worker",
);
await migrate(pool);
const metrics = createMetrics();
const runs = new RunRepository(pool);
const llm = config.ANTHROPIC_API_KEY ? new ClaudeLlm(config.ANTHROPIC_API_KEY, config.JUDGE_MODEL, config.LLM_TIMEOUT_MS) : noLlm;
if (!llm.enabled) log.warn("ANTHROPIC_API_KEY is not set: only submitted copy can be scored, and judge criteria are skipped");
const deps = { repo: runs, llm, metrics, log, maxAttempts: config.JOB_MAX_ATTEMPTS };
// A lease outlives the slowest job: up to 4 model calls (generate, judge, two compares), each with the SDK's 2 retries.
const leaseMs = config.LLM_TIMEOUT_MS * 3 * 4 + 30_000;

let lastLoop = Date.now();
const stop = new AbortController();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming, let in-flight jobs finish and record their results, then release resources.
  // Jobs cut off by the deadline keep their lease and are picked up again once it expires.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

function start(p: Promise<void>, what: object) {
  const tracked = p
    .catch((err: unknown) => log.error({ err, ...what }, "job failed to record; it will be retried after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake(); // a slot is free: claim the next job now rather than at the next poll
    });
  inFlight.add(tracked);
}

let wake = () => {};
let lastBacklog = 0;

async function tick() {
  const free = config.WORKER_CONCURRENCY - inFlight.size;
  const items = free > 0 ? await runs.claim(free, leaseMs) : [];
  for (const item of items) start(processItem(item, deps), { itemId: item.id });
  // Counting the queues is the costly part of a tick, so it runs once per poll interval, not once per claim.
  if (Date.now() - lastBacklog >= config.POLL_INTERVAL_MS) {
    lastBacklog = Date.now();
    metrics.queueBacklog.set({ queue: "run_items" }, await runs.backlog());
  }
  return items.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    // Poll again straight away while there is work and spare capacity.
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    // Sleep until the poll interval passes, a job finishes, or shutdown starts.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
