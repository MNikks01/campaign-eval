import { z } from "zod";

const Env = z.object({
  API_URL: z.string().url().default("http://localhost:3000"),
  /** The team's API key. Read only on the server: pages and server actions call the API, the browser never does. */
  WEB_API_KEY: z.string().min(1).optional(),
});
const env = () => Env.parse({ API_URL: process.env.API_URL || undefined, WEB_API_KEY: process.env.WEB_API_KEY || undefined });

export const Id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const PromptSchema = z.object({
  id: z.number(),
  name: z.string(),
  latestVersion: z.number().nullable(),
  cases: z.number(),
  createdAt: z.string(),
});
export const VersionSchema = z.object({
  id: z.number(),
  version: z.number(),
  model: z.string(),
  notes: z.string(),
  template: z.string(),
  createdAt: z.string(),
});

export const CriterionSchema = z.object({
  id: z.string(),
  kind: z.enum(["judge", "banned_phrases", "required_phrases", "max_length"]),
  weight: z.number(),
  blocking: z.boolean(),
  description: z.string().optional(),
  phrases: z.array(z.string()).optional(),
  chars: z.number().optional(),
  anchors: z.array(z.object({ copy: z.string(), pass: z.boolean(), why: z.string() })).optional(),
});
export const RubricSchema = z.object({
  id: z.number(),
  name: z.string(),
  passThreshold: z.number(),
  criteria: z.array(CriterionSchema),
  createdAt: z.string(),
});

const RunBase = z.object({
  id: z.number(),
  promptId: z.number(),
  version: z.number(),
  model: z.string(),
  rubricName: z.string(),
  baselineRunId: z.number().nullable(),
  status: z.enum(["queued", "done"]),
  createdAt: z.string(),
});
export const RunListSchema = z.object({
  runs: z.array(RunBase.extend({ cases: z.number(), passed: z.number(), passRate: z.number().nullable() })),
});

const Verdict = z.object({ id: z.string(), pass: z.boolean().nullable(), reason: z.string() });
const Pairwise = z.object({ winner: z.enum(["baseline", "candidate", "tie"]), reason: z.string() }).nullable();

export const RunSchema = RunBase.extend({
  finishedAt: z.string().nullable(),
  passThreshold: z.number(),
  criteria: z.array(CriterionSchema),
  summary: z.object({
    cases: z.number(),
    pending: z.number(),
    passed: z.number(),
    errors: z.number(),
    passRate: z.number().nullable(),
    meanScore: z.number().nullable(),
    blockingFailures: z.number(),
    criteria: z.array(
      z.object({ id: z.string(), kind: z.string(), blocking: z.boolean(), passed: z.number(), failed: z.number(), skipped: z.number() }),
    ),
    pairwise: z.object({ candidate: z.number(), baseline: z.number(), tie: z.number() }).nullable(),
  }),
});
export type Run = z.infer<typeof RunSchema>;

export const ItemsSchema = z.object({
  items: z.array(
    z.object({
      caseId: z.number(),
      caseName: z.string(),
      status: z.string(),
      output: z.string().nullable(),
      results: z.array(Verdict).nullable(),
      score: z.number().nullable(),
      passed: z.boolean().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type Item = z.infer<typeof ItemsSchema>["items"][number];

const Side = z.object({ output: z.string().nullable(), score: z.number().nullable(), passed: z.boolean().nullable() });
export const DiffSchema = z.object({
  cases: z.array(
    z.object({
      caseId: z.number(),
      caseName: z.string(),
      change: z.enum(["regressed", "fixed", "same", "new"]),
      baseline: Side.nullable(),
      candidate: Side,
      flipped: z.array(z.object({ id: z.string(), from: z.boolean(), to: z.boolean(), reason: z.string() })),
      pairwise: Pairwise,
    }),
  ),
});
export type DiffCase = z.infer<typeof DiffSchema>["cases"][number];

export const GateSchema = z.object({ status: z.enum(["pending", "pass", "fail"]), reasons: z.array(z.string()) });

const ErrorBody = z.object({
  error: z.string(),
  issues: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }).optional(),
});

export class NotConfigured extends Error {}
export const configured = () => Boolean(env().WEB_API_KEY);

async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const { API_URL, WEB_API_KEY } = env();
  if (!WEB_API_KEY) throw new NotConfigured("WEB_API_KEY is not set");
  return fetchImpl(new URL(path, API_URL), {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${WEB_API_KEY}`, "content-type": "application/json", ...init.headers },
  });
}

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await call(path, {}, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}

/** Server-side POST for server actions. A 4xx comes back as its message so the form can show it; 5xx throws. */
export async function apiPost(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await call(path, { method: "POST", body: JSON.stringify(body) }, fetchImpl);
  if (res.ok) return { ok: true };
  if (res.status >= 500) throw new Error(`API ${res.status} for ${path}`);
  const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { ok: false, error: `Request failed (${res.status})` };
  // A validation 400 names the fields at fault, e.g. "criteria: Too small: expected number to be >=1".
  const { error, issues } = parsed.data;
  const details = [...(issues?.formErrors ?? []), ...Object.entries(issues?.fieldErrors ?? {}).map(([f, ms]) => `${f}: ${ms.join(", ")}`)];
  return { ok: false, error: details.length ? details.join("; ") : error };
}
