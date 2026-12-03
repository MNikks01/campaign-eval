import { describe, expect, it } from "vitest";
import { Criterion } from "../../src/modules/rubrics/schemas.js";
import { diffRuns, gate, resolvePairwise, summarize, type ItemView } from "../../src/modules/runs/report.js";

const criteria = [
  Criterion.parse({ id: "legal", kind: "banned_phrases", phrases: ["guaranteed"], blocking: true }),
  Criterion.parse({ id: "tone", kind: "judge", description: "Confident, not pushy" }),
];
const item = (caseId: number, passed: boolean | null, over: Partial<ItemView> = {}): ItemView => ({
  caseId,
  caseName: `case-${caseId}`,
  status: "done",
  output: `copy ${caseId}`,
  results: [
    { id: "legal", pass: true, reason: "" },
    { id: "tone", pass: passed, reason: "" },
  ],
  score: passed === null ? null : passed ? 1 : 0.5,
  passed,
  pairwise: null,
  error: null,
  ...over,
});
const opts = { minPassRate: 0.5, maxRegressions: 0 };

describe("run reports", () => {
  it("counts a pairwise win only when both orders agree", () => {
    expect(resolvePairwise("second", "first")).toBe("candidate");
    expect(resolvePairwise("first", "second")).toBe("baseline");
    expect(resolvePairwise("first", "first")).toBe("tie"); // the judge just preferred whatever came first
    expect(resolvePairwise("tie", "tie")).toBe("tie");
  });

  it("summarizes pass rate, criteria and pairwise results", () => {
    const items = [
      item(1, true, { pairwise: { winner: "candidate", reason: "" } }),
      item(2, false, {
        results: [
          { id: "legal", pass: false, reason: "" },
          { id: "tone", pass: true, reason: "" },
        ],
      }),
      item(3, null, { status: "queued", results: null }),
    ];
    const s = summarize(items, criteria);
    expect(s).toMatchObject({ cases: 3, pending: 1, passed: 1, passRate: 0.5, meanScore: 0.75, blockingFailures: 1 });
    expect(s.criteria[0]).toMatchObject({ id: "legal", passed: 1, failed: 1, skipped: 0 });
    expect(s.pairwise).toEqual({ candidate: 1, baseline: 0, tie: 0 });
  });

  it("diffs against the baseline case by case", () => {
    const baseline = [item(1, true), item(2, false), item(3, true)];
    const candidate = [item(1, false), item(2, true), item(3, true), item(4, true)];
    const diff = diffRuns(baseline, candidate);
    expect(diff.map((d) => d.change)).toEqual(["regressed", "fixed", "same", "new"]);
    expect(diff[0]!.flipped).toEqual([{ id: "tone", from: true, to: false, reason: "" }]);
  });

  it("gates on pending work, blocking rules, unchecked rules, pass rate and regressions", () => {
    expect(gate(summarize([item(1, true, { status: "running" })], criteria), null, opts).status).toBe("pending");
    expect(gate(summarize([item(1, true), item(2, false)], criteria), null, opts)).toEqual({ status: "pass", reasons: [] });

    const broken = item(1, false, {
      results: [
        { id: "legal", pass: false, reason: "" },
        { id: "tone", pass: true, reason: "" },
      ],
    });
    expect(gate(summarize([broken], criteria), null, opts).reasons).toEqual([
      "1 cases broke a blocking rule",
      "pass rate 0.00 is under 0.5",
    ]);

    const unchecked = item(1, true, {
      results: [
        { id: "legal", pass: null, reason: "" },
        { id: "tone", pass: true, reason: "" },
      ],
    });
    expect(gate(summarize([unchecked], criteria), null, opts).reasons).toEqual(["blocking criteria not checked: legal"]);

    const diff = diffRuns([item(1, true), item(2, true)], [item(1, false), item(2, true)]);
    const g = gate(summarize([item(1, false), item(2, true)], criteria), diff, opts);
    expect(g).toEqual({ status: "fail", reasons: ["1 cases regressed: case-1"] });
    expect(gate(summarize([item(1, false), item(2, true)], criteria), diff, { ...opts, maxRegressions: 1 }).status).toBe("pass");
  });
});
