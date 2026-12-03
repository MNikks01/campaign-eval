import { expect, test, type APIRequestContext } from "@playwright/test";

// Must be the web app's own key (WEB_API_KEY): the dashboard shows only that key's data.
const API = process.env.API_URL ?? "http://localhost:3000";
const KEY = process.env.E2E_API_KEY;
const name = `e2e-launch-${Date.now()}`;
let candidateRun = 0;

async function waitDone(request: APIRequestContext, id: number, headers: Record<string, string>) {
  await expect
    .poll(async () => ((await (await request.get(`${API}/v1/runs/${id}`, { headers })).json()) as { status: string }).status, {
      timeout: 60_000,
    })
    .toBe("done");
}

// Seeds a prompt with two versions and two cases, scores submitted copy for v1, then v2 against it.
test.beforeAll(async ({ request }) => {
  test.skip(!KEY, "E2E_API_KEY not set");
  const headers = { authorization: `Bearer ${KEY}` };
  const post = async (path: string, data: object) =>
    (await (await request.post(`${API}${path}`, { headers, data })).json()) as { id: number };
  const prompt = await post("/v1/prompts", { name });
  const v1 = await post(`/v1/prompts/${prompt.id}/versions`, { template: "Ad for {{product}}", model: "claude-opus-5-5" });
  const v2 = await post(`/v1/prompts/${prompt.id}/versions`, { template: "Ad for {{product}} with a demo CTA", model: "claude-opus-5-5" });
  await post(`/v1/prompts/${prompt.id}/cases`, {
    cases: [
      { name: "fintech", vars: { product: "Ledgerly" } },
      { name: "devtools", vars: { product: "Shipfast" } },
    ],
  });
  const rubric = await post("/v1/rubrics", {
    name: "e2e compliance",
    passThreshold: 0.5,
    criteria: [
      { id: "no-guarantees", kind: "banned_phrases", phrases: ["guaranteed"], blocking: true },
      { id: "cta", kind: "required_phrases", phrases: ["book a demo"] },
    ],
  });
  const cases = ((await (await request.get(`${API}/v1/prompts/${prompt.id}/cases`, { headers })).json()) as { cases: { id: number }[] })
    .cases;
  const base = await post("/v1/runs", {
    promptVersionId: v1.id,
    rubricId: rubric.id,
    outputs: [
      { caseId: cases[0]!.id, text: "Ledgerly: savings guaranteed." },
      { caseId: cases[1]!.id, text: "Shipfast ships. Book a demo." },
    ],
  });
  await waitDone(request, base.id, headers);
  const next = await post("/v1/runs", {
    promptVersionId: v2.id,
    rubricId: rubric.id,
    baselineRunId: base.id,
    outputs: [
      { caseId: cases[0]!.id, text: "Ledgerly closes books in days. Book a demo." },
      { caseId: cases[1]!.id, text: "Shipfast ships. Book a demo." },
    ],
  });
  candidateRun = next.id;
  await waitDone(request, next.id, headers);
});

test("walks from a prompt to a run and shows the gate and the diff against the baseline", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Prompts" })).toBeVisible();
  await page.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.getByRole("link", { name: `#${candidateRun}` }).click();

  await expect(page.getByRole("heading", { name: /Run #\d+: v2/ })).toBeVisible();
  const summary = page.getByRole("region", { name: "Summary" });
  await expect(summary).toContainText("pass");
  await expect(summary).toContainText("100% (2/2)");
  const fintech = page.getByRole("article", { name: "fintech" });
  await expect(fintech).toContainText("fixed");
  expect((await fintech.locator("del").allTextContents()).join("")).toContain("guaranteed.");
  expect((await fintech.locator("ins").allTextContents()).join("")).toContain("Book a demo.");
  await expect(fintech).toContainText("no-guarantees fail → pass");
  await expect(page.getByRole("article", { name: "devtools" })).toContainText("same");
});

test("builds a rubric in the browser and shows the API's validation errors", async ({ page }) => {
  await page.goto("/rubrics");
  const rubric = `e2e brand ${Date.now()}`;
  await page.getByLabel("Name").fill(rubric);
  await page.getByLabel("Criterion 1 id").fill("no-hype");
  await page.getByLabel("Criterion 1 rule").fill("revolutionary\nbest in class");
  await page.getByRole("button", { name: "Create rubric" }).click();
  const created = page.getByRole("region", { name: rubric });
  await expect(created).toContainText("revolutionary, best in class");

  await page.getByLabel("Name").fill("broken");
  await page.getByLabel("Criterion 1 kind").selectOption("max_length");
  await page.getByLabel("Criterion 1 rule").fill("0");
  await page.getByRole("button", { name: "Create rubric" }).click();
  await expect(page.locator("form").getByRole("alert")).toContainText("criteria:");
});

test("unknown runs show not found and pages send security headers", async ({ page, request }) => {
  await page.goto("/runs/999999999");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  await page.goto("/prompts/abc");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  const res = await request.get("/");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
});
