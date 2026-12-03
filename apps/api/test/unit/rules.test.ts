import { describe, expect, it } from "vitest";
import { checkRule, containsPhrase, scoreCase } from "../../src/modules/rubrics/rules.js";
import { Criterion, NewRubric } from "../../src/modules/rubrics/schemas.js";

const c = (raw: object) => Criterion.parse(raw);

describe("rule criteria", () => {
  it("matches whole phrases, case-insensitively, across whitespace", () => {
    expect(containsPhrase("Start your FREE trial", "free")).toBe(true);
    expect(containsPhrase("Freedom to grow", "free")).toBe(false);
    expect(containsPhrase("Guaranteed\n results in days", "guaranteed results")).toBe(true);
    expect(containsPhrase("Costs $5 (per seat)", "(per seat)")).toBe(true); // regex characters are literal
  });

  it("checks banned and required phrases and length", () => {
    const banned = c({ id: "claims", kind: "banned_phrases", phrases: ["guaranteed", "best in class"] });
    expect(checkRule(banned, "Guaranteed ROI, best in class.")).toEqual({
      id: "claims",
      pass: false,
      reason: "contains banned: guaranteed, best in class",
    });
    const required = c({ id: "cta", kind: "required_phrases", phrases: ["Book a demo"] });
    expect(checkRule(required, "book a demo today")?.pass).toBe(true);
    const short = c({ id: "len", kind: "max_length", chars: 5 });
    expect(checkRule(short, "héllo")).toMatchObject({ pass: true, reason: "5 of 5 characters" });
    expect(checkRule(short, "hello!")?.pass).toBe(false);
    expect(checkRule(c({ id: "tone", kind: "judge", description: "Confident, not pushy" }), "x")).toBeNull();
  });

  it("weights criteria, ignores skipped ones and lets a blocking failure fail the case", () => {
    const criteria = [
      c({ id: "a", kind: "max_length", chars: 10, weight: 3 }),
      c({ id: "b", kind: "max_length", chars: 10 }),
      c({ id: "legal", kind: "max_length", chars: 10, blocking: true, weight: 0.1 }),
      c({ id: "tone", kind: "judge", description: "Confident tone" }),
    ];
    const v = (id: string, pass: boolean | null) => ({ id, pass, reason: "" });
    expect(scoreCase(criteria, [v("a", true), v("b", false), v("legal", true), v("tone", null)], 0.75)).toEqual({
      score: 3.1 / 4.1,
      passed: true,
    });
    expect(scoreCase(criteria, [v("a", true), v("b", true), v("legal", false), v("tone", true)], 0.5).passed).toBe(false);
    expect(scoreCase(criteria, [v("tone", null)], 0)).toEqual({ score: null, passed: false });
  });

  it("validates rubrics", () => {
    const ok = NewRubric.parse({ name: "Brand", criteria: [{ id: "len", kind: "max_length", chars: 280 }] });
    expect(ok).toMatchObject({ passThreshold: 0.8, criteria: [{ weight: 1, blocking: false }] });
    const dup = { name: "x", criteria: [ok.criteria[0], ok.criteria[0]] };
    expect(NewRubric.safeParse(dup).success).toBe(false);
    expect(NewRubric.safeParse({ name: "x", criteria: [{ id: "Bad Id", kind: "max_length", chars: 1 }] }).success).toBe(false);
  });
});
