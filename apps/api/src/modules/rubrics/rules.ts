import type { Criterion, Verdict } from "./schemas.js";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-phrase, case-insensitive match: "free" matches "Free trial" but not "freedom". */
export function containsPhrase(text: string, phrase: string): boolean {
  const words = phrase.trim().split(/\s+/).map(escapeRegExp).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Checks a rule criterion in code. Judge criteria need the model and return null here. */
export function checkRule(c: Criterion, copy: string): Verdict | null {
  switch (c.kind) {
    case "banned_phrases": {
      const found = c.phrases.filter((p) => containsPhrase(copy, p));
      return { id: c.id, pass: found.length === 0, reason: found.length ? `contains banned: ${found.join(", ")}` : "no banned phrases" };
    }
    case "required_phrases": {
      const missing = c.phrases.filter((p) => !containsPhrase(copy, p));
      return {
        id: c.id,
        pass: missing.length === 0,
        reason: missing.length ? `missing: ${missing.join(", ")}` : "all required phrases present",
      };
    }
    case "max_length": {
      const n = [...copy].length;
      return { id: c.id, pass: n <= c.chars, reason: `${n} of ${c.chars} characters` };
    }
    case "judge":
      return null;
  }
}

export interface CaseScore {
  /** Weighted share of the criteria that were checked; null when nothing could be checked. */
  score: number | null;
  passed: boolean;
}

/** Scores one case. Skipped criteria are left out of the score; any failed blocking criterion fails the case. */
export function scoreCase(criteria: Criterion[], verdicts: Verdict[], passThreshold: number): CaseScore {
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  let total = 0;
  let earned = 0;
  let blocked = false;
  for (const c of criteria) {
    const pass = byId.get(c.id)?.pass ?? null;
    if (pass === null) continue;
    total += c.weight;
    if (pass) earned += c.weight;
    else if (c.blocking) blocked = true;
  }
  const score = total === 0 ? null : earned / total;
  return { score, passed: score !== null && !blocked && score >= passThreshold - 1e-9 };
}
