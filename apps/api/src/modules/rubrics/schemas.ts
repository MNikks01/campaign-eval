import { z } from "zod";

const base = {
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/, "id must be 1-40 lowercase letters, digits, _ or -"),
  weight: z.number().positive().max(100).default(1),
  /** A blocking criterion fails the case on its own, whatever the score (compliance rules, banned claims). */
  blocking: z.boolean().default(false),
};
const phrases = z.array(z.string().trim().min(1).max(200)).min(1).max(100);

/** An example the judge sees with its expected verdict; a few of these calibrate it to the team's own reading. */
export const Anchor = z.object({ copy: z.string().min(1).max(4_000), pass: z.boolean(), why: z.string().max(500).default("") });

export const Criterion = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("judge"), description: z.string().min(5).max(1_000), anchors: z.array(Anchor).max(6).default([]) }),
  z.object({ ...base, kind: z.literal("banned_phrases"), phrases }),
  z.object({ ...base, kind: z.literal("required_phrases"), phrases }),
  z.object({ ...base, kind: z.literal("max_length"), chars: z.number().int().min(1).max(100_000) }),
]);
export type Criterion = z.infer<typeof Criterion>;
export type JudgeCriterion = Extract<Criterion, { kind: "judge" }>;

export const NewRubric = z.object({
  name: z.string().trim().min(1).max(200),
  /** Share of the weighted criteria a case must pass. */
  passThreshold: z.number().min(0).max(1).default(0.8),
  criteria: z
    .array(Criterion)
    .min(1)
    .max(30)
    .refine((cs) => new Set(cs.map((c) => c.id)).size === cs.length, { message: "criterion ids must be unique" }),
});
export type NewRubric = z.infer<typeof NewRubric>;

/** One criterion's verdict on one piece of copy. pass is null when the criterion was skipped (judge off). */
export const Verdict = z.object({ id: z.string(), pass: z.boolean().nullable(), reason: z.string() });
export type Verdict = z.infer<typeof Verdict>;
