export const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
export const when = (iso: string) => iso.slice(0, 16).replace("T", " ");

export type Token = { type: "same" | "add" | "del"; text: string };

/**
 * Word-level diff (LCS) for the side-by-side copy view: what the new version removed and added. Copy is short, but
 * past 2,000 words a side the O(n·m) table is skipped and the whole text shows as replaced.
 */
export function wordDiff(before: string, after: string): Token[] {
  const a = before.split(/(\s+)/).filter(Boolean);
  const b = after.split(/(\s+)/).filter(Boolean);
  if (a.length > 4_000 || b.length > 4_000)
    return [
      { type: "del", text: before },
      { type: "add", text: after },
    ];
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: Token[] = [];
  const push = (type: Token["type"], text: string) => {
    const last = out.at(-1);
    if (last?.type === type) last.text += text;
    else out.push({ type, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("same", a[i++]!);
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) push("del", a[i++]!);
    else push("add", b[j++]!);
  }
  while (i < a.length) push("del", a[i++]!);
  while (j < b.length) push("add", b[j++]!);
  return out;
}
