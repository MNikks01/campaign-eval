import type { Metadata } from "next";
import { z } from "zod";
import { apiGet, RubricSchema } from "@/lib/api";
import { pct } from "@/lib/format";
import { Badge } from "../ui";
import { RubricBuilder } from "./RubricBuilder";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Rubrics" };

const KIND = { judge: "LLM judge", banned_phrases: "Banned", required_phrases: "Required", max_length: "Max length" };

export default async function RubricsPage() {
  const data = await apiGet("/v1/rubrics?limit=100", z.object({ rubrics: z.array(RubricSchema) }));
  return (
    <div className="space-y-8">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Rubrics</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          Rule criteria are checked in code. LLM-judge criteria go to Claude, calibrated with example verdicts added through the API. A
          blocking criterion fails a case on its own. Rubrics can&apos;t be edited, so old runs keep the rules they were scored with.
        </p>
      </section>
      <RubricBuilder />
      <div className="space-y-4">
        {data?.rubrics.map((r) => (
          <section key={r.id} className="space-y-2 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800" aria-label={r.name}>
            <h2 className="font-semibold">
              {r.name}{" "}
              <span className="text-sm font-normal text-zinc-500">
                #{r.id} · pass at {pct(r.passThreshold)}
              </span>
            </h2>
            <ul className="space-y-1 text-sm">
              {r.criteria.map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline gap-2">
                  <code>{c.id}</code>
                  <Badge tone="neutral">{KIND[c.kind]}</Badge>
                  {c.blocking && <Badge tone="bad">blocking</Badge>}
                  <span className="text-zinc-600 dark:text-zinc-400">
                    {c.description ?? c.phrases?.join(", ") ?? (c.chars === undefined ? "" : `${c.chars} characters`)}
                    {c.weight !== 1 && ` · weight ${c.weight}`}
                    {c.anchors?.length ? ` · ${c.anchors.length} calibration examples` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
