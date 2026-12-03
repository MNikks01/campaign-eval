import { z } from "zod";

export const NewPrompt = z.object({ name: z.string().trim().min(1).max(200) });

export const NewVersion = z.object({
  /** The prompt sent to the model, with `{{var}}` placeholders filled from each case. */
  template: z.string().min(1).max(20_000),
  model: z.string().regex(/^[\w.:/@-]{1,128}$/),
  notes: z.string().max(1_000).default(""),
});
export type NewVersion = z.infer<typeof NewVersion>;

const VarValue = z.union([z.string().max(10_000), z.number(), z.boolean()]);
export const NewCases = z.object({
  cases: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        vars: z.record(z.string().regex(/^[A-Za-z_]\w{0,63}$/), VarValue).refine((v) => Object.keys(v).length <= 50, "at most 50 vars"),
      }),
    )
    .min(1)
    .max(100),
});
export type NewCase = z.infer<typeof NewCases>["cases"][number];
