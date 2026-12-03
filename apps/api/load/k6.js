// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=cev_... load/k6.js
// Exercises the API itself: dashboard reads (run summary, gate, diff, run list) and CI starting runs with submitted copy.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const JSON_AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };
const CASES = 20;

export const options = {
  scenarios: {
    readers: {
      executor: "ramping-vus",
      exec: "read",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
    runs: { executor: "constant-arrival-rate", exec: "startRun", rate: 5, timeUnit: "1s", duration: "40s", preAllocatedVUs: 10 },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
    "http_req_duration{scenario:runs}": ["p(95)<500"],
  },
};

const post = (path, body) => http.post(`${BASE}${path}`, JSON.stringify(body), JSON_AUTH);

export function setup() {
  const promptId = post("/v1/prompts", { name: `k6-${Date.now()}` }).json("id");
  const versionId = post(`/v1/prompts/${promptId}/versions`, { template: "Ad for {{product}}", model: "claude-opus-5-5" }).json("id");
  const cases = Array.from({ length: CASES }, (_, i) => ({ name: `case-${i}`, vars: { product: `Product ${i}` } }));
  post(`/v1/prompts/${promptId}/cases`, { cases });
  const rubricId = post("/v1/rubrics", {
    name: "k6",
    criteria: [
      { id: "no-guarantees", kind: "banned_phrases", phrases: ["guaranteed", "risk-free"], blocking: true },
      { id: "cta", kind: "required_phrases", phrases: ["book a demo"] },
      { id: "length", kind: "max_length", chars: 280 },
    ],
  }).json("id");
  const caseIds = http
    .get(`${BASE}/v1/prompts/${promptId}/cases?limit=100`, JSON_AUTH)
    .json("cases")
    .map((c) => c.id);
  const outputs = caseIds.map((caseId, i) => ({
    caseId,
    text: i % 4 ? `Product ${i} closes books faster. Book a demo.` : "Results guaranteed!",
  }));
  const baselineRunId = post("/v1/runs", { promptVersionId: versionId, rubricId, outputs }).json("id");
  return { promptId, versionId, rubricId, outputs, baselineRunId };
}

export function read(data) {
  const res = http.batch([
    ["GET", `${BASE}/v1/runs/${data.baselineRunId}`, null, JSON_AUTH],
    ["GET", `${BASE}/v1/runs/${data.baselineRunId}/gate`, null, JSON_AUTH],
    ["GET", `${BASE}/v1/prompts/${data.promptId}/runs`, null, JSON_AUTH],
  ]);
  check(res[0], { "run 200": (r) => r.status === 200 });
  check(res[1], { "gate 200": (r) => r.status === 200 });
  check(res[2], { "runs 200": (r) => r.status === 200 });
  sleep(0.5); // think time
}

export function startRun(data) {
  check(post("/v1/runs", { promptVersionId: data.versionId, rubricId: data.rubricId, outputs: data.outputs }), {
    "run 202": (r) => r.status === 202,
  });
}
