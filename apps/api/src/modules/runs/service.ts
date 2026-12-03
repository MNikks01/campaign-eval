import type { PromptRepository } from "../prompts/repository.js";
import { placeholders } from "../prompts/template.js";
import type { RubricRepository } from "../rubrics/repository.js";
import type { RunRepository } from "./repository.js";
import type { NewRun } from "./schemas.js";

export type StartResult = { error: string } | { id: number; cases: number };

/** Checks a run request against the registry and queues one item per golden case. */
export class RunService {
  constructor(
    private readonly prompts: PromptRepository,
    private readonly rubrics: RubricRepository,
    private readonly runs: RunRepository,
    private readonly llmEnabled: boolean,
  ) {}

  async start(owner: number, req: NewRun): Promise<StartResult> {
    const version = await this.prompts.getVersion(owner, req.promptVersionId);
    if (!version) return { error: "promptVersionId not found" };
    if (!(await this.rubrics.get(owner, req.rubricId))) return { error: "rubricId not found" };
    const cases = await this.prompts.allCases(version.promptId);
    if (!cases.length) return { error: "the prompt has no cases yet" };

    if (req.baselineRunId !== undefined) {
      const baseline = await this.runs.get(owner, req.baselineRunId);
      if (!baseline || baseline.promptId !== version.promptId) return { error: "baselineRunId must be a run of the same prompt" };
      if (baseline.status !== "done") return { error: "the baseline run has not finished" };
    }

    let outputs: Map<number, string> | null = null;
    if (req.outputs) {
      outputs = new Map(req.outputs.map((o) => [o.caseId, o.text]));
      const known = new Set(cases.map((c) => c.id));
      if ([...outputs.keys()].some((id) => !known.has(id))) return { error: "outputs name cases that are not in this prompt" };
    } else {
      if (!this.llmEnabled) return { error: "Generating copy needs ANTHROPIC_API_KEY; submit outputs instead" };
      const needed = placeholders(version.template);
      const incomplete = cases.filter((c) => needed.some((n) => !(n in c.vars))).map((c) => c.name);
      if (incomplete.length) return { error: `cases are missing template variables: ${incomplete.slice(0, 10).join(", ")}` };
    }

    const id = await this.runs.create(
      owner,
      { promptId: version.promptId, promptVersionId: version.id, rubricId: req.rubricId, baselineRunId: req.baselineRunId ?? null },
      cases.map((c) => ({ caseId: c.id, output: outputs?.get(c.id) ?? null, submitted: outputs !== null })),
    );
    return { id, cases: cases.length };
  }
}
