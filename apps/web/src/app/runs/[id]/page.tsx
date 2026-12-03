import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { apiGet, DiffSchema, GateSchema, Id, ItemsSchema, RunSchema, type DiffCase, type Item } from "@/lib/api";
import { pct, when, wordDiff } from "@/lib/format";
import { Badge, Table, Td } from "../../ui";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = Id.safeParse((await params).id);
  return { title: id.success ? `Run #${id.data}` : "Run not found" };
}

const CHANGE = { regressed: "bad", fixed: "good", same: "neutral", new: "neutral" } as const;

export default async function RunPage({ params }: Props) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const run = await apiGet(`/v1/runs/${id.data}`, RunSchema);
  if (!run) notFound();
  const [gate, items, diff] = await Promise.all([
    apiGet(`/v1/runs/${run.id}/gate`, GateSchema),
    apiGet(`/v1/runs/${run.id}/items?limit=100`, ItemsSchema),
    run.baselineRunId === null ? null : apiGet(`/v1/runs/${run.id}/diff`, DiffSchema),
  ]);
  const s = run.summary;

  return (
    <div className="space-y-10">
      <div className="space-y-1">
        <Link href={`/prompts/${run.promptId}`} className="text-sm text-zinc-500 hover:underline">
          ← Prompt
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">
          Run #{run.id}: v{run.version}
        </h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          {run.model} · {run.rubricName} ·{" "}
          {run.status === "done" ? `finished ${when(run.finishedAt ?? run.createdAt)} UTC` : `${s.pending} cases left`}
          {run.baselineRunId !== null && (
            <>
              {" · against "}
              <Link href={`/runs/${run.baselineRunId}`} className="underline">
                run #{run.baselineRunId}
              </Link>
            </>
          )}
        </p>
      </div>

      <section className="grid gap-4 sm:grid-cols-4" aria-label="Summary">
        <Stat
          label="Launch gate"
          value={gate?.status ?? "—"}
          tone={gate?.status === "pass" ? "good" : gate?.status === "fail" ? "bad" : "neutral"}
        />
        <Stat label="Pass rate" value={`${pct(s.passRate)} (${s.passed}/${s.cases})`} />
        <Stat label="Blocking failures" value={String(s.blockingFailures)} tone={s.blockingFailures ? "bad" : "neutral"} />
        <Stat
          label="Pairwise vs baseline"
          value={s.pairwise ? `${s.pairwise.candidate} won · ${s.pairwise.baseline} lost · ${s.pairwise.tie} tied` : "—"}
        />
      </section>
      {gate && gate.reasons.length > 0 && (
        <ul className="list-inside list-disc text-sm text-zinc-700 dark:text-zinc-300" aria-label="Gate reasons">
          {gate.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Criteria</h2>
        <Table head={["Criterion", "Kind", "Passed", "Failed", "Skipped"]}>
          {s.criteria.map((c) => (
            <tr key={c.id}>
              <Td>
                <code>{c.id}</code> {c.blocking && <Badge tone="bad">blocking</Badge>}
              </Td>
              <Td>{c.kind.replace("_", " ")}</Td>
              <Td className="tabular-nums">{c.passed}</Td>
              <Td className="tabular-nums">{c.failed}</Td>
              <Td className="tabular-nums">{c.skipped}</Td>
            </tr>
          ))}
        </Table>
      </section>

      {diff ? <DiffView cases={diff.cases} /> : <Cases items={items?.items ?? []} />}
    </div>
  );
}

function Stat({ label, value, tone = "neutral" }: { label: string; value: string; tone?: "good" | "bad" | "neutral" }) {
  const color = { good: "text-emerald-700 dark:text-emerald-400", bad: "text-red-700 dark:text-red-400", neutral: "" }[tone];
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${color}`}>{value}</div>
    </div>
  );
}

function Cases({ items }: { items: Item[] }) {
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Cases</h2>
      <Table head={["Case", "Result", "Copy", "Verdicts"]}>
        {items.map((i) => (
          <tr key={i.caseId}>
            <Td className="font-medium">{i.caseName}</Td>
            <Td>
              {i.passed === null ? (
                <Badge tone="neutral">{i.status}</Badge>
              ) : (
                <Badge tone={i.passed ? "good" : "bad"}>{i.passed ? "pass" : "fail"}</Badge>
              )}
            </Td>
            <Td className="max-w-md whitespace-pre-wrap">{i.output ?? <span className="text-zinc-500">{i.error}</span>}</Td>
            <Td>
              <ul className="space-y-1 text-xs">
                {i.results?.map((v) => (
                  <li key={v.id}>
                    <span
                      className={
                        v.pass === null
                          ? "text-zinc-500"
                          : v.pass
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-red-700 dark:text-red-400"
                      }
                    >
                      {v.pass === null ? "skipped" : v.pass ? "pass" : "fail"}
                    </span>{" "}
                    <code>{v.id}</code>: {v.reason}
                  </li>
                ))}
              </ul>
            </Td>
          </tr>
        ))}
      </Table>
    </section>
  );
}

function DiffView({ cases }: { cases: DiffCase[] }) {
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">Diff against the baseline</h2>
      {cases.map((c) => (
        <article key={c.caseId} className="space-y-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800" aria-label={c.caseName}>
          <header className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">{c.caseName}</h3>
            <Badge tone={CHANGE[c.change]}>{c.change}</Badge>
            <span className="text-sm text-zinc-500">
              score {pct(c.baseline?.score ?? null)} → {pct(c.candidate.score)}
              {c.pairwise && ` · judge prefers ${c.pairwise.winner === "tie" ? "neither" : `the ${c.pairwise.winner}`}`}
            </span>
          </header>
          <p className="whitespace-pre-wrap text-sm leading-relaxed">
            {wordDiff(c.baseline?.output ?? "", c.candidate.output ?? "").map((t, i) =>
              t.type === "same" ? (
                <span key={i}>{t.text}</span>
              ) : t.type === "del" ? (
                <del key={i} className="mr-1 bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300">
                  {t.text}
                </del>
              ) : (
                <ins key={i} className="bg-emerald-100 text-emerald-800 no-underline dark:bg-emerald-950 dark:text-emerald-300">
                  {t.text}
                </ins>
              ),
            )}
          </p>
          {c.flipped.length > 0 && (
            <ul className="text-xs text-zinc-600 dark:text-zinc-400">
              {c.flipped.map((f) => (
                <li key={f.id}>
                  <code>{f.id}</code> {f.from ? "pass" : "fail"} → {f.to ? "pass" : "fail"}: {f.reason}
                </li>
              ))}
            </ul>
          )}
        </article>
      ))}
    </section>
  );
}
