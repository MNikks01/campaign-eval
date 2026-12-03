import { z } from "zod";

const Id = z.number().int().positive();

export const NewRun = z.object({
  promptVersionId: Id,
  rubricId: Id,
  /** A finished run of the same prompt to diff against and compare pairwise. */
  baselineRunId: Id.optional(),
  /** Copy your own system produced, per case. Absent: the worker runs the prompt version on Claude. */
  outputs: z
    .array(z.object({ caseId: Id, text: z.string().min(1).max(20_000) }))
    .min(1)
    .max(500)
    .refine((os) => new Set(os.map((o) => o.caseId)).size === os.length, { message: "caseId must be unique" })
    .optional(),
});
export type NewRun = z.infer<typeof NewRun>;

export const GateQuery = z.object({
  minPassRate: z.coerce.number().min(0).max(1).default(0.9),
  maxRegressions: z.coerce.number().int().min(0).default(0),
});
