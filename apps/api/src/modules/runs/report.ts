import type { Preference } from "../llm/claude.js";
import type { Criterion, Verdict } from "../rubrics/schemas.js";

export type Winner = "baseline" | "candidate" | "tie";

export interface ItemView {
  caseId: number;
  caseName: string;
  status: "queued" | "running" | "done" | "failed";
  output: string | null;
  results: Verdict[] | null;
  score: number | null;
  passed: boolean | null;
  pairwise: { winner: Winner; reason: string } | null;
  error: string | null;
}

/**
 * Pairwise verdict from two judge calls with the order swapped (baseline first, then candidate first). A winner
 * counts only when both orders agree; disagreement is position bias, so it is a tie.
 */
export function resolvePairwise(baselineFirst: Preference, candidateFirst: Preference): Winner {
  const a: Winner = baselineFirst === "first" ? "baseline" : baselineFirst === "second" ? "candidate" : "tie";
  const b: Winner = candidateFirst === "first" ? "candidate" : candidateFirst === "second" ? "baseline" : "tie";
  return a === b ? a : "tie";
}

export function summarize(items: ItemView[], criteria: Criterion[]) {
  const done = items.filter((i) => i.status === "done" || i.status === "failed");
  const scored = done.filter((i) => i.score !== null);
  const blocking = new Set(criteria.filter((c) => c.blocking).map((c) => c.id));
  const verdicts = done.flatMap((i) => i.results ?? []);
  const count = (w: Winner) => items.filter((i) => i.pairwise?.winner === w).length;
  return {
    cases: items.length,
    pending: items.length - done.length,
    passed: done.filter((i) => i.passed).length,
    /** Cases with no copy or no verdict: a generation failure, a missing submission, or a job the worker gave up on. */
    errors: done.filter((i) => i.error !== null).length,
    passRate: done.length ? done.filter((i) => i.passed).length / done.length : null,
    meanScore: scored.length ? scored.reduce((s, i) => s + i.score!, 0) / scored.length : null,
    blockingFailures: done.filter((i) => (i.results ?? []).some((v) => blocking.has(v.id) && v.pass === false)).length,
    criteria: criteria.map((c) => {
      const mine = verdicts.filter((v) => v.id === c.id);
      return {
        id: c.id,
        kind: c.kind,
        blocking: c.blocking,
        passed: mine.filter((v) => v.pass === true).length,
        failed: mine.filter((v) => v.pass === false).length,
        skipped: mine.filter((v) => v.pass === null).length,
      };
    }),
    pairwise: items.some((i) => i.pairwise) ? { candidate: count("candidate"), baseline: count("baseline"), tie: count("tie") } : null,
  };
}
export type Summary = ReturnType<typeof summarize>;

export type Change = "regressed" | "fixed" | "same" | "new";

/** Case-by-case comparison with the baseline run: what changed in the copy, the score and the verdicts. */
export function diffRuns(baseline: ItemView[], candidate: ItemView[]) {
  const before = new Map(baseline.map((i) => [i.caseId, i]));
  return candidate.map((c) => {
    const b = before.get(c.caseId) ?? null;
    const change: Change = !b ? "new" : b.passed && c.passed === false ? "regressed" : !b.passed && c.passed ? "fixed" : "same";
    const flipped = (c.results ?? []).flatMap((v) => {
      const old = b?.results?.find((o) => o.id === v.id);
      return old && old.pass !== null && v.pass !== null && old.pass !== v.pass
        ? [{ id: v.id, from: old.pass, to: v.pass, reason: v.reason }]
        : [];
    });
    return {
      caseId: c.caseId,
      caseName: c.caseName,
      change,
      baseline: b && { output: b.output, score: b.score, passed: b.passed },
      candidate: { output: c.output, score: c.score, passed: c.passed },
      flipped,
      pairwise: c.pairwise,
    };
  });
}
export type DiffRow = ReturnType<typeof diffRuns>[number];

export interface GateOptions {
  /** Minimum share of cases that must pass. */
  minPassRate: number;
  /** Cases allowed to go from passing in the baseline to failing. */
  maxRegressions: number;
}

/**
 * The launch gate CI calls: fails on any blocking-rule failure, a pass rate under the bar, regressions against the
 * baseline, or blocking criteria that could not be checked (judge off), since an unchecked compliance rule is not a pass.
 */
export function gate(summary: Summary, diff: DiffRow[] | null, opts: GateOptions) {
  if (summary.pending > 0) return { status: "pending" as const, reasons: [`${summary.pending} cases still running`] };
  const reasons: string[] = [];
  if (summary.blockingFailures) reasons.push(`${summary.blockingFailures} cases broke a blocking rule`);
  const unchecked = summary.criteria.filter((c) => c.blocking && c.skipped > 0).map((c) => c.id);
  if (unchecked.length) reasons.push(`blocking criteria not checked: ${unchecked.join(", ")}`);
  if (summary.passRate === null || summary.passRate < opts.minPassRate)
    reasons.push(`pass rate ${summary.passRate === null ? "n/a" : summary.passRate.toFixed(2)} is under ${opts.minPassRate}`);
  const regressed = (diff ?? []).filter((d) => d.change === "regressed").map((d) => d.caseName);
  if (regressed.length > opts.maxRegressions) reasons.push(`${regressed.length} cases regressed: ${regressed.join(", ")}`);
  return { status: reasons.length ? ("fail" as const) : ("pass" as const), reasons };
}
