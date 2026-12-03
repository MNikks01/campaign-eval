import { describe, expect, it } from "vitest";
import { placeholders, render } from "../../src/modules/prompts/template.js";

describe("prompt templates", () => {
  it("finds placeholders once each, in order", () => {
    expect(placeholders("Write for {{ audience }} about {{product}}; mention {{audience}} again. {{ not valid-name }}")).toEqual([
      "audience",
      "product",
    ]);
  });
  it("fills vars and refuses a missing one", () => {
    expect(render("Hi {{name}}, {{n}} seats, trial: {{trial}}", { name: "Ana", n: 5, trial: true })).toBe("Hi Ana, 5 seats, trial: true");
    expect(() => render("{{missing}}", {})).toThrow(/missing variable missing/);
  });
});
