"use client";

import { useActionState, useEffect, useState } from "react";
import { createRubric, type FormState } from "./actions";

type Kind = "judge" | "banned_phrases" | "required_phrases" | "max_length";
type Row = { id: string; kind: Kind; weight: number; blocking: boolean; text: string };

const KINDS: { value: Kind; label: string; hint: string }[] = [
  { value: "judge", label: "LLM judge", hint: "What the copy must do, e.g. Confident and specific, never pushy" },
  { value: "banned_phrases", label: "Banned phrases", hint: "One per line, e.g. guaranteed" },
  { value: "required_phrases", label: "Required phrases", hint: "One per line, e.g. Book a demo" },
  { value: "max_length", label: "Max length", hint: "Characters, e.g. 280" },
];

const blank = (n: number): Row => ({ id: `rule-${n}`, kind: "banned_phrases", weight: 1, blocking: false, text: "" });

/** Turns form rows into the API's rubric shape. */
function toCriterion(r: Row) {
  const base = { id: r.id.trim(), kind: r.kind, weight: r.weight, blocking: r.blocking };
  if (r.kind === "judge") return { ...base, description: r.text.trim() };
  if (r.kind === "max_length") return { ...base, chars: Number(r.text) };
  return {
    ...base,
    phrases: r.text
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean),
  };
}

const input = "rounded-md border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700";

export function RubricBuilder() {
  const [state, action, pending] = useActionState<FormState, FormData>(createRubric, { error: null, created: 0 });
  const [name, setName] = useState("");
  const [threshold, setThreshold] = useState(0.8);
  const [rows, setRows] = useState<Row[]>([blank(1)]);
  const update = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  // A created rubric clears the form for the next one.
  useEffect(() => {
    if (state.created) {
      setName("");
      setRows([blank(1)]);
    }
  }, [state.created]);

  return (
    <form action={action} className="space-y-4 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <h2 className="text-lg font-semibold">New rubric</h2>
      <div className="flex flex-wrap gap-4">
        <label className="flex flex-col gap-1 text-sm">
          Name
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Pass threshold (0 to 1)
          <input
            className={input}
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={threshold}
            onChange={(e) => setThreshold(Number(e.target.value))}
          />
        </label>
      </div>
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Criteria</legend>
        {rows.map((r, i) => (
          <div key={i} className="grid gap-2 rounded-md bg-zinc-50 p-3 sm:grid-cols-[8rem_10rem_1fr_5rem_auto_auto] dark:bg-zinc-900">
            <input
              className={input}
              aria-label={`Criterion ${i + 1} id`}
              value={r.id}
              onChange={(e) => update(i, { id: e.target.value })}
            />
            <select
              className={input}
              aria-label={`Criterion ${i + 1} kind`}
              value={r.kind}
              onChange={(e) => update(i, { kind: KINDS.find((k) => k.value === e.target.value)?.value ?? r.kind })}
            >
              {KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
            <textarea
              className={input}
              rows={2}
              aria-label={`Criterion ${i + 1} rule`}
              placeholder={KINDS.find((k) => k.value === r.kind)!.hint}
              value={r.text}
              onChange={(e) => update(i, { text: e.target.value })}
            />
            <input
              className={input}
              type="number"
              min={0.1}
              step="any"
              aria-label={`Criterion ${i + 1} weight`}
              value={r.weight}
              onChange={(e) => update(i, { weight: Number(e.target.value) })}
            />
            <label className="flex items-center gap-1 text-sm">
              <input type="checkbox" checked={r.blocking} onChange={(e) => update(i, { blocking: e.target.checked })} /> Blocking
            </label>
            <button type="button" className="text-sm text-zinc-500 hover:underline" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <button type="button" className="text-sm underline" onClick={() => setRows([...rows, blank(rows.length + 1)])}>
          Add criterion
        </button>
      </fieldset>
      <input type="hidden" name="rubric" value={JSON.stringify({ name, passThreshold: threshold, criteria: rows.map(toCriterion) })} />
      {state.error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {state.error}
        </p>
      )}
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {pending ? "Saving…" : "Create rubric"}
      </button>
    </form>
  );
}
