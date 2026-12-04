import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { LlmError, noLlm, type Llm } from "../../src/modules/llm/claude.js";
import { RunRepository } from "../../src/modules/runs/repository.js";
import { processItem, type RunWorkerDeps } from "../../src/modules/runs/worker.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `campaigneval_test_${process.pid}_${Date.now()}`;
const silent = { error() {} };
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  RUN_RATE_LIMIT_PER_MINUTE: 1000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
  MAX_CASES_PER_PROMPT: 6,
};

// v1 makes a banned claim; v2 drops it and adds the required call to action.
const V1 = { template: "Write a LinkedIn ad for {{product}} aimed at {{audience}}. Say results are guaranteed.", model: "claude-test" };
const V2 = { template: "Write a LinkedIn ad for {{product}} aimed at {{audience}}. End with: Book a demo.", model: "claude-test" };
const CASES = [
  { name: "fintech-cfo", vars: { product: "Ledgerly", audience: "CFOs" } },
  { name: "devtools-cto", vars: { product: "Shipfast", audience: "CTOs" } },
  { name: "hr-vp", vars: { product: "Hirewell", audience: "VPs of People" } },
];
const RUBRIC = {
  name: "Brand and compliance",
  passThreshold: 0.6,
  criteria: [
    { id: "no-guarantees", kind: "banned_phrases", phrases: ["guaranteed", "risk-free"], blocking: true },
    { id: "cta", kind: "required_phrases", phrases: ["book a demo"] },
    { id: "length", kind: "max_length", chars: 400 },
    { id: "tone", kind: "judge", description: "Confident and specific, never pushy", weight: 2 },
  ],
};

describe.skipIf(!adminUrl)("campaign eval API, queue, diff and gate (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let runs: RunRepository;
  let key: string;
  let otherKey: string;
  const calls = { generate: 0, judge: 0, compare: 0 };
  const down = { judge: false, compare: false };
  // A stand-in for Claude: "generates" by echoing the prompt, fails tone on "!!!", and prefers copy without guarantees.
  const llm: Llm = {
    enabled: true,
    generate(_model, prompt) {
      calls.generate++;
      return Promise.resolve(prompt.includes("guaranteed") ? `${prompt} Results guaranteed.` : prompt);
    },
    judge(criteria, copy) {
      calls.judge++;
      if (down.judge) return Promise.reject(new LlmError("model rate limited", true));
      return Promise.resolve(criteria.map((c) => ({ id: c.id, pass: !copy.includes("!!!"), reason: "checked" })));
    },
    compare(_criteria, first, second) {
      calls.compare++;
      if (down.compare) return Promise.reject(new LlmError("model overloaded", true));
      const bad = (s: string) => /guaranteed/i.test(s);
      return Promise.resolve({ winner: bad(first) === bad(second) ? "tie" : bad(first) ? "second" : "first", reason: "fewer claims" });
    },
  };
  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const post = (url: string, payload: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url, headers: { ...auth(k), ...headers }, payload });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const deps = (over: Partial<RunWorkerDeps> = {}): RunWorkerDeps => ({
    repo: runs,
    llm,
    metrics: createMetrics(),
    log: silent,
    maxAttempts: 3,
    random: () => 0,
    ...over,
  });
  /** Runs the worker in-process until the queue is empty. */
  const drain = async (d = deps()) => {
    for (let i = 0; i < 50; i++) {
      const items = await runs.claim(10, 60_000);
      if (!items.length) return;
      await Promise.all(items.map((item) => processItem(item, d)));
    }
    throw new Error("queue did not drain");
  };
  let seq = 0;
  /** A prompt with v1, v2, three cases and the rubric. */
  const setup = async (k = key) => {
    const prompt = await post("/v1/prompts", { name: `ad-${++seq}` }, k);
    expect(prompt.statusCode).toBe(201);
    const promptId = Number(prompt.json().id);
    const v1 = Number((await post(`/v1/prompts/${promptId}/versions`, V1, k)).json().id);
    const v2 = Number((await post(`/v1/prompts/${promptId}/versions`, V2, k)).json().id);
    expect((await post(`/v1/prompts/${promptId}/cases`, { cases: CASES }, k)).json()).toEqual({ added: 3, full: false });
    const rubricId = Number((await post("/v1/rubrics", RUBRIC, k)).json().id);
    const caseIds = ((await get(`/v1/prompts/${promptId}/cases`, k)).json().cases as { id: number }[]).map((c) => c.id);
    return { promptId, v1, v2, rubricId, caseIds };
  };
  const startRun = async (body: object, k = key) => {
    const res = await post("/v1/runs", body, k);
    expect(res.statusCode).toBe(202);
    return Number(res.json().id);
  };

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // DROP DATABASE ... WITH (FORCE) in afterAll kills any backend still open; don't let that crash the run.
    for (const p of [admin, pool]) p.on("error", () => {});
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_idempotency.sql"]);
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    runs = new RunRepository(pool);
    app = buildApp({ config, pool, llmEnabled: true });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("requires a valid key and scopes everything to it", async () => {
    expect((await inject(app, "/v1/prompts")).statusCode).toBe(401);
    expect((await get("/v1/prompts", "cev_wrong")).statusCode).toBe(401);
    const { promptId, rubricId, v1 } = await setup();
    for (const url of [`/v1/prompts/${promptId}`, `/v1/prompts/${promptId}/cases`, `/v1/rubrics/${rubricId}`, `/v1/prompt-versions/${v1}`])
      expect((await get(url, otherKey)).statusCode).toBe(404);
    expect((await post("/v1/runs", { promptVersionId: v1, rubricId }, otherKey)).json()).toEqual({ error: "promptVersionId not found" });
  });

  it("registers prompts, numbered versions and golden cases", async () => {
    const { promptId } = await setup();
    expect((await post("/v1/prompts", { name: `ad-${seq}` })).statusCode).toBe(409);
    const versions = (await get(`/v1/prompts/${promptId}/versions`)).json().versions as { version: number }[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect((await get(`/v1/prompts/${promptId}`)).json()).toMatchObject({ latestVersion: 2, cases: 3 });

    // Concurrent registrations still get distinct numbers.
    const many = await Promise.all([1, 2, 3, 4].map(() => post(`/v1/prompts/${promptId}/versions`, V2)));
    expect(many.map((r) => Number(r.json().version)).sort()).toEqual([3, 4, 5, 6]);

    // Existing names are skipped; the cap (6 here) stops the rest.
    const more = Array.from({ length: 5 }, (_, i) => ({ name: `extra-${i}`, vars: { product: "x", audience: "y" } }));
    expect((await post(`/v1/prompts/${promptId}/cases`, { cases: [CASES[0], ...more] })).json()).toEqual({ added: 3, full: true });
  });

  it("rejects invalid input with safe 400s", async () => {
    const { promptId } = await setup();
    expect((await post(`/v1/prompts/${promptId}/versions`, { template: "x", model: "bad model!" })).statusCode).toBe(400);
    expect((await post("/v1/rubrics", { name: "x", criteria: [RUBRIC.criteria[0], RUBRIC.criteria[0]] })).statusCode).toBe(400);
    expect((await post("/v1/rubrics", { name: "x", criteria: [{ id: "a", kind: "unknown" }] })).statusCode).toBe(400);
    expect((await post(`/v1/prompts/${promptId}/cases`, { cases: [{ name: "x", vars: { "bad-key": 1 } }] })).statusCode).toBe(400);
    expect((await get("/v1/prompts?limit=500")).statusCode).toBe(400);
    expect((await get("/v1/runs/abc")).statusCode).toBe(404);
  });

  it("runs a version, diffs the next one against it pairwise, and gates both", async () => {
    const { v1, v2, rubricId } = await setup();
    const baseline = await startRun({ promptVersionId: v1, rubricId });
    await drain();
    const first = (await get(`/v1/runs/${baseline}`)).json();
    expect(first).toMatchObject({ status: "done", version: 1, summary: { cases: 3, passed: 0, passRate: 0, blockingFailures: 3 } });
    const firstItems = (await get(`/v1/runs/${baseline}/items`)).json().items as {
      output: string;
      results: { id: string; pass: boolean }[];
    }[];
    expect(firstItems[0]!.output).toContain("Ledgerly");
    expect(firstItems[0]!.results.map((r) => [r.id, r.pass])).toEqual([
      ["no-guarantees", false],
      ["cta", false],
      ["length", true],
      ["tone", true],
    ]);
    expect((await get(`/v1/runs/${baseline}/gate`)).json()).toMatchObject({
      status: "fail",
      reasons: ["3 cases broke a blocking rule", "pass rate 0.00 is under 0.9"],
    });
    expect((await get(`/v1/runs/${baseline}/diff`)).statusCode).toBe(400);

    const candidate = await startRun({ promptVersionId: v2, rubricId, baselineRunId: baseline });
    expect((await get(`/v1/runs/${candidate}/gate`)).json().status).toBe("pending");
    await drain();
    const second = (await get(`/v1/runs/${candidate}`)).json();
    expect(second.summary).toMatchObject({ passed: 3, passRate: 1, meanScore: 1, pairwise: { candidate: 3, baseline: 0, tie: 0 } });
    const diff = (await get(`/v1/runs/${candidate}/diff`)).json();
    expect(diff.cases.map((c: { change: string }) => c.change)).toEqual(["fixed", "fixed", "fixed"]);
    expect(diff.cases[0].flipped.map((f: { id: string }) => f.id)).toEqual(["no-guarantees", "cta"]);
    expect((await get(`/v1/runs/${candidate}/gate`)).json()).toEqual({ runId: candidate, status: "pass", reasons: [] });

    // Going back to v1 against the passing run is a regression the gate catches.
    const back = await startRun({ promptVersionId: v1, rubricId, baselineRunId: candidate });
    await drain();
    const gate = (await get(`/v1/runs/${back}/gate?minPassRate=0&maxRegressions=2`)).json();
    expect(gate.reasons).toContain("3 cases regressed: fintech-cfo, devtools-cto, hr-vp");
    const list = (await get(`/v1/prompts/${second.promptId}/runs`)).json().runs as { id: number; passRate: number }[];
    expect(list.map((r) => [r.id, r.passRate])).toEqual([
      [back, 0],
      [candidate, 1],
      [baseline, 0],
    ]);
  });

  it("refuses runs it cannot do", async () => {
    const a = await setup();
    const b = await setup();
    const notDone = await startRun({ promptVersionId: a.v1, rubricId: a.rubricId });
    expect((await post("/v1/runs", { promptVersionId: a.v2, rubricId: a.rubricId, baselineRunId: notDone })).json()).toEqual({
      error: "the baseline run has not finished",
    });
    await drain();
    expect((await post("/v1/runs", { promptVersionId: b.v2, rubricId: b.rubricId, baselineRunId: notDone })).json().error).toBe(
      "baselineRunId must be a run of the same prompt",
    );
    const foreign = { promptVersionId: a.v1, rubricId: a.rubricId, outputs: [{ caseId: b.caseIds[0], text: "x" }] };
    expect((await post("/v1/runs", foreign)).json().error).toBe("outputs name cases that are not in this prompt");
    await post(`/v1/prompts/${a.promptId}/cases`, { cases: [{ name: "no-audience", vars: { product: "x" } }] });
    expect((await post("/v1/runs", { promptVersionId: a.v1, rubricId: a.rubricId })).json().error).toBe(
      "cases are missing template variables: no-audience",
    );
    const offline = buildApp({ config, pool, llmEnabled: false });
    const res = await inject(offline, {
      method: "POST",
      url: "/v1/runs",
      headers: auth(key),
      payload: { promptVersionId: b.v1, rubricId: b.rubricId },
    });
    expect(res.json().error).toBe("Generating copy needs ANTHROPIC_API_KEY; submit outputs instead");
  });

  it("scores submitted copy without a model key, skipping the judge", async () => {
    const { v2, rubricId, caseIds } = await setup();
    const outputs = [
      { caseId: caseIds[0]!, text: "Ledgerly closes your books in days. Book a demo." },
      { caseId: caseIds[1]!, text: "Shipfast: deploys guaranteed to work. Book a demo." },
    ];
    const run = await startRun({ promptVersionId: v2, rubricId, outputs });
    const before = { ...calls };
    await drain(deps({ llm: noLlm }));
    expect(calls).toEqual(before);
    const items = (await get(`/v1/runs/${run}/items`)).json().items as {
      passed: boolean;
      error: string | null;
      results: { pass: boolean | null }[] | null;
    }[];
    expect(items.map((i) => i.passed)).toEqual([true, false, false]);
    expect(items[0]!.results!.map((r) => r.pass)).toEqual([true, true, true, null]);
    expect(items[2]!.error).toBe("no output submitted");
    const summary = (await get(`/v1/runs/${run}`)).json().summary;
    expect(summary).toMatchObject({ passed: 1, errors: 1, blockingFailures: 1 });
    expect(summary.criteria.find((c: { id: string }) => c.id === "tone")).toMatchObject({ skipped: 2 });
  });

  it("retries a rate-limited judge, resumes without paying twice, and gives up after the attempt limit", async () => {
    const { v1, v2, rubricId } = await setup();
    const baseline = await startRun({ promptVersionId: v1, rubricId });
    await drain();
    const run = await startRun({ promptVersionId: v2, rubricId, baselineRunId: baseline });

    down.judge = true;
    for (const item of await runs.claim(10, 60_000)) await processItem(item, deps());
    expect((await get(`/v1/runs/${run}/items`)).json().items.map((i: { error: string }) => i.error)).toEqual(
      Array(3).fill("judge: model rate limited"),
    );
    down.judge = false;

    // The judge succeeds, then the pairwise call fails: the copy and verdicts are kept for the retry.
    down.compare = true;
    for (const item of await runs.claim(10, 60_000)) await processItem(item, deps());
    down.compare = false;
    const judged = calls.judge;
    const generated = calls.generate;
    await drain();
    expect(calls.judge).toBe(judged);
    expect(calls.generate).toBe(generated);
    expect((await get(`/v1/runs/${run}`)).json()).toMatchObject({ status: "done", summary: { passed: 3, pairwise: { candidate: 3 } } });

    const doomed = await startRun({ promptVersionId: v2, rubricId });
    down.judge = true;
    for (let i = 0; i < 4; i++) for (const item of await runs.claim(10, 60_000)) await processItem(item, deps());
    down.judge = false;
    const items = (await get(`/v1/runs/${doomed}/items`)).json().items as { status: string; error: string }[];
    expect(items.map((i) => i.status)).toEqual(["failed", "failed", "failed"]);
    expect(items[0]!.error).toBe("judge: model rate limited");
    expect((await get(`/v1/runs/${doomed}`)).json()).toMatchObject({ status: "done", summary: { errors: 3, passRate: 0 } });
  });

  it("replays a run start with the same Idempotency-Key and rejects a changed body", async () => {
    const { v1, v2, rubricId } = await setup();
    const headers = { "idempotency-key": "run-key-0001" };
    const a = await post("/v1/runs", { promptVersionId: v1, rubricId }, key, headers);
    const b = await post("/v1/runs", { promptVersionId: v1, rubricId }, key, headers);
    expect(b.json().id).toBe(a.json().id);
    expect((await post("/v1/runs", { promptVersionId: v2, rubricId }, key, headers)).statusCode).toBe(422);
    await drain();
  });

  it("lets concurrent workers claim disjoint items, reclaims a dead worker's item and closes the run once", async () => {
    const { v2, rubricId } = await setup();
    const run = await startRun({ promptVersionId: v2, rubricId });
    const [a, b] = await Promise.all([runs.claim(2, 60_000), runs.claim(2, 60_000)]);
    const ids = [...a, ...b].map((i) => i.id);
    expect(ids.length).toBe(3);
    expect(new Set(ids).size).toBe(3);
    // One worker "dies": its item comes back once the lease expires.
    const dead = [...a, ...b][0]!;
    await pool.query("UPDATE run_items SET locked_until = now() - interval '1 second' WHERE id = $1", [dead.id]);
    await Promise.all([...a, ...b].filter((i) => i !== dead).map((item) => processItem(item, deps())));
    const again = await runs.claim(10, 60_000);
    expect(again.map((i) => [i.id, i.attempts])).toEqual([[dead.id, 2]]);
    await processItem(again[0]!, deps());
    const { rows } = await pool.query<{ status: string }>("SELECT status FROM runs WHERE id = $1", [run]);
    expect(rows[0]!.status).toBe("done");
  });

  it("limits how fast one key can start runs", async () => {
    const { v2, rubricId } = await setup();
    const strict = buildApp({ config: { ...config, RUN_RATE_LIMIT_PER_MINUTE: 2 }, pool, llmEnabled: true });
    const start = () => inject(strict, { method: "POST", url: "/v1/runs", headers: auth(key), payload: { promptVersionId: v2, rubricId } });
    expect((await start()).statusCode).toBe(202);
    expect((await start()).statusCode).toBe(202);
    expect((await start()).statusCode).toBe(429);
    await drain();
  });
});
