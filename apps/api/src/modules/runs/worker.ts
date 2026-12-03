import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { LlmError, type Llm } from "../llm/claude.js";
import { render } from "../prompts/template.js";
import { checkRule, scoreCase } from "../rubrics/rules.js";
import type { JudgeCriterion, Verdict } from "../rubrics/schemas.js";
import { resolvePairwise, type Winner } from "./report.js";
import type { ClaimedItem, RunRepository } from "./repository.js";

export interface RunWorkerDeps {
  repo: RunRepository;
  llm: Llm;
  metrics: Metrics;
  log: { error(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
}

type Purpose = "generate" | "judge" | "compare";

/**
 * Scores one case: gets the copy (as submitted, or by running the prompt version on Claude), checks rule criteria in
 * code, asks the judge about the rest, and compares with the baseline copy in both orders. Each paid step is saved
 * before the next, so a retry resumes where it failed. Retryable model failures go back on the queue with backoff.
 */
export async function processItem(item: ClaimedItem, d: RunWorkerDeps): Promise<void> {
  if (item.attempts > d.maxAttempts) return d.repo.fail(item, `gave up after ${d.maxAttempts} attempts`);
  if (item.output === null && item.submitted) {
    d.metrics.items.inc({ outcome: "error" });
    return d.repo.complete(item, { results: null, score: null, passed: false, pairwise: null, error: "no output submitted" });
  }

  const judgeCriteria = item.criteria.filter((c): c is JudgeCriterion => c.kind === "judge");
  let step: Purpose = "generate";
  const call = async <T>(purpose: Purpose, fn: () => Promise<T>) => {
    step = purpose;
    const result = await d.metrics.track("anthropic", fn);
    d.metrics.llmCalls.inc({ purpose, status: "ok" });
    return result;
  };

  try {
    let output = item.output;
    if (output === null) {
      const started = performance.now();
      const prompt = render(item.template, item.vars);
      output = await call("generate", () => d.llm.generate(item.model, prompt));
      await d.repo.saveOutput(item.id, output, Math.round(performance.now() - started));
    }

    let results = item.results;
    if (results === null) {
      const rules = item.criteria.flatMap((c) => checkRule(c, output) ?? []);
      let judged: Verdict[] = [];
      if (judgeCriteria.length && d.llm.enabled) judged = await call("judge", () => d.llm.judge(judgeCriteria, output));
      else judged = judgeCriteria.map((c) => ({ id: c.id, pass: null, reason: "skipped: ANTHROPIC_API_KEY is not set" }));
      // Keep the rubric's order so verdicts read the way the rubric was written.
      const all = [...rules, ...judged];
      results = item.criteria.map((c) => all.find((v) => v.id === c.id)!);
      if (judged.some((v) => v.pass !== null)) await d.repo.saveResults(item.id, results);
    }

    let pairwise: { winner: Winner; reason: string } | null = null;
    if (item.baselineOutput !== null && judgeCriteria.length && d.llm.enabled) {
      const baseline = item.baselineOutput;
      const a = await call("compare", () => d.llm.compare(judgeCriteria, baseline, output));
      const b = await call("compare", () => d.llm.compare(judgeCriteria, output, baseline));
      const winner = resolvePairwise(a.winner, b.winner);
      pairwise = {
        winner,
        reason: winner === "tie" && a.winner !== "tie" && b.winner !== "tie" ? "the judge's pick changed with the order" : a.reason,
      };
    }

    const { score, passed } = scoreCase(item.criteria, results, item.passThreshold);
    d.metrics.items.inc({ outcome: passed ? "passed" : "failed" });
    await d.repo.complete(item, { results, score, passed, pairwise, error: null });
  } catch (err) {
    const retry = err instanceof LlmError && err.retryable && item.attempts < d.maxAttempts;
    d.metrics.llmCalls.inc({ purpose: step, status: retry ? "retry" : "failed" });
    if (!(err instanceof LlmError)) d.log.error({ err, itemId: item.id }, "run item crashed");
    const message = err instanceof LlmError ? `${step}: ${err.message}` : "unexpected error";
    if (retry) return d.repo.retry(item.id, backoffMs(item.attempts, d.random), message);
    d.metrics.items.inc({ outcome: "error" });
    return d.repo.fail(item, message);
  }
}
