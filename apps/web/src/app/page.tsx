import Link from "next/link";
import { apiGet, configured, PromptSchema } from "@/lib/api";
import { when } from "@/lib/format";
import { z } from "zod";
import { Empty, Table, Td } from "./ui";

export const dynamic = "force-dynamic";

export default async function PromptsPage() {
  if (!configured())
    return <p className="text-zinc-600">Set WEB_API_KEY to the team&apos;s API key (node dist/keys.js) and restart the web app.</p>;
  const data = await apiGet("/v1/prompts?limit=100", z.object({ prompts: z.array(PromptSchema) }));
  const prompts = data?.prompts ?? [];
  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Prompts</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          Each prompt has numbered versions and a golden set of cases. A run scores one version on every case against a rubric, and can be
          diffed against an earlier run before the copy launches.
        </p>
      </section>
      <Table
        head={["Prompt", "Latest version", "Cases", "Created (UTC)"]}
        empty={prompts.length ? undefined : <Empty cols={4}>No prompts yet. Register one with POST /v1/prompts.</Empty>}
      >
        {prompts.map((p) => (
          <tr key={p.id}>
            <Td>
              <Link href={`/prompts/${p.id}`} className="font-medium underline-offset-4 hover:underline">
                {p.name}
              </Link>
            </Td>
            <Td>{p.latestVersion === null ? "—" : `v${p.latestVersion}`}</Td>
            <Td className="tabular-nums">{p.cases}</Td>
            <Td className="tabular-nums">{when(p.createdAt)}</Td>
          </tr>
        ))}
      </Table>
    </div>
  );
}
