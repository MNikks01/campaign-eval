import { describe, expect, it } from "vitest";
import { pct, wordDiff } from "@/lib/format";

describe("format helpers", () => {
  it("formats rates", () => {
    expect(pct(null)).toBe("—");
    expect(pct(0.666)).toBe("67%");
  });

  it("diffs copy word by word and round-trips both sides", () => {
    const before = "Results guaranteed for CFOs. Start now!";
    const after = "Close your books faster, CFOs. Book a demo.";
    const tokens = wordDiff(before, after);
    expect(
      tokens
        .filter((t) => t.type !== "add")
        .map((t) => t.text)
        .join(""),
    ).toBe(before);
    expect(
      tokens
        .filter((t) => t.type !== "del")
        .map((t) => t.text)
        .join(""),
    ).toBe(after);
    expect(wordDiff("same words", "same words")).toEqual([{ type: "same", text: "same words" }]);
    expect(wordDiff("a b", "a c b")).toEqual([
      { type: "same", text: "a " },
      { type: "add", text: "c " },
      { type: "same", text: "b" },
    ]);
  });

  it("falls back to a whole replacement for very long copy", () => {
    const long = "w ".repeat(3_000);
    expect(wordDiff(long, "x")).toEqual([
      { type: "del", text: long },
      { type: "add", text: "x" },
    ]);
  });
});
