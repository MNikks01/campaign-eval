import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { apiGet, Id, PromptSchema, RunListSchema, VersionSchema } from "@/lib/api";
import { pct, when } from "@/lib/format";
import { Badge, Empty, Table, Td } from "../../ui";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export const metadata: Metadata = { title: "Prompt" };

export default async function PromptPage({ params }: Props) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const prompt = await apiGet(`/v1/prompts/${id.data}`, PromptSchema);
  if (!prompt) notFound();
  const [versions, runs] = await Promise.all([
    apiGet(`/v1/prompts/${id.data}/versions?limit=100`, z.object({ versions: z.array(VersionSchema) })),
    apiGet(`/v1/prompts/${id.data}/runs?limit=100`, RunListSchema),
  ]);

  return (
    <div className="space-y-10">
      <div className="space-y-1">
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          ← All prompts
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">{prompt.name}</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">{prompt.cases} golden cases</p>
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Runs</h2>
        <Table
          head={["Run", "Version", "Rubric", "Pass rate", "Baseline", "Started (UTC)"]}
          empty={runs?.runs.length ? undefined : <Empty cols={6}>No runs yet. Start one with POST /v1/runs.</Empty>}
        >
          {runs?.runs.map((r) => (
            <tr key={r.id}>
              <Td>
                <Link href={`/runs/${r.id}`} className="font-medium underline-offset-4 hover:underline">
                  #{r.id}
                </Link>
              </Td>
              <Td>
                v{r.version} <span className="text-zinc-500">{r.model}</span>
              </Td>
              <Td>{r.rubricName}</Td>
              <Td>
                {r.status === "done" ? (
                  <Badge tone={r.passRate === 1 ? "good" : "bad"}>
                    {pct(r.passRate)} ({r.passed}/{r.cases})
                  </Badge>
                ) : (
                  <Badge tone="neutral">running</Badge>
                )}
              </Td>
              <Td>{r.baselineRunId === null ? "—" : `#${r.baselineRunId}`}</Td>
              <Td className="tabular-nums">{when(r.createdAt)}</Td>
            </tr>
          ))}
        </Table>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Versions</h2>
        <div className="space-y-3">
          {versions?.versions.map((v) => (
            <details key={v.id} className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
              <summary className="cursor-pointer text-sm">
                <span className="font-medium">v{v.version}</span> · {v.model} · {when(v.createdAt)}
                {v.notes && <span className="text-zinc-500"> · {v.notes}</span>}
              </summary>
              <pre className="mt-3 whitespace-pre-wrap text-xs text-zinc-700 dark:text-zinc-300">{v.template}</pre>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
