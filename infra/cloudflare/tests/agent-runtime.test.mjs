import test from "node:test";
import assert from "node:assert/strict";
import { runAgentWorker, isAgentExecutionEnabled } from "../src/agent-runtime.mjs";

function streamedNimResponse(content, promptTokens = 12, completionTokens = 5) {
  const model = "stepfun-ai/step-5-preview";
  const chunks = [
    { model, choices: [{ delta: { role: "assistant", content } }] },
    { model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } }
  ];
  const body = chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function nimEnv() {
  return {
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "stepfun-ai/step-5-preview",
    TELEGRAM_OWNER_ID: "12345",
    DB: {
      prepare(sql) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes("SELECT enabled FROM nvidia_runtime_control")) return { enabled: 1 };
                if (sql.includes("FROM nvidia_provider_registry")) return {
                  provider: "nvidia-nim", endpoint: "https://integrate.api.nvidia.com",
                  model_id: "stepfun-ai/step-5-preview", credential_binding: "NVIDIA_NIM_API_KEY",
                  allowed_environment: "development", enabled: 1, production_eligible: 0,
                  entitlement_status: "developer_preview_verified", max_requests_per_day: 10,
                  max_tokens_per_day: 20000
                };
                return sql.includes("INSERT INTO inference_quota_daily")
                  ? { quota_date: "2026-11-10", requests_reserved: 1, tokens_reserved: 100 }
                  : { requests_used: 1, tokens_used: 28 };
              },
            };
          },
        };
      },
    },
  };
}

test("agent execution remains locked unless explicit flags, current entitlement, key and model are present", () => {
  assert.equal(isAgentExecutionEnabled({}), false);
  assert.equal(isAgentExecutionEnabled({
    CLOUDPILOT_AGENT_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_ACCESS_VERIFIED_AT: new Date().toISOString(),
  }), false);
  assert.equal(isAgentExecutionEnabled(nimEnv()), true);
});

test("side-effect tools are blocked without a separate owner approval", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected network request"); };
  try {
    const result = await runAgentWorker(nimEnv(), {
      id: "step-1", agent: "builder", tool: "repository_write",
      description: "edit a file", acceptance_criteria: "file is updated",
      risk: "high",
      tool_input: { path: "packages/example.ts", content: "export const x = 1;", message: "Update example", expected_sha: null },
    }, { objective: "test" });
    assert.equal(result.status, "blocked");
    assert.match(result.error, /separate owner approval/);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("tool=none agent fails closed when execution gate is disabled", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected network request"); };
  try {
    const result = await runAgentWorker({}, {
      id: "step-1", agent: "analyst", tool: "none",
      description: "analyze", acceptance_criteria: "evidence", risk: "medium", tool_input: {},
    }, { objective: "test" });
    assert.equal(result.status, "blocked");
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("data_analysis adapter is deterministic, bounded and read-only", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return streamedNimResponse("Evidence summary: one prior result.", 20, 8);
  };
  try {
    const result = await runAgentWorker(nimEnv(), {
      id: "step-2", agent: "analyst", tool: "data_analysis",
      description: "Analyze prior evidence", acceptance_criteria: "Report evidence counts",
      risk: "medium", tool_input: {},
    }, {
      objective: "Summarize evidence",
      priorResults: [{ step_id: "step-1", result_text: "Verified test output" }],
    });
    assert.equal(result.status, "completed");
    const userMessage = requestBody.messages.find((message) => message.role === "user").content;
    const input = JSON.parse(userMessage);
    assert.equal(input.adapter_result.tool, "data_analysis");
    assert.equal(input.adapter_result.status, "completed");
    const evidence = JSON.parse(input.adapter_result.output);
    assert.equal(evidence.evidence_items, 1);
    assert.equal(evidence.non_empty_results, 1);
    assert.deepEqual(evidence.completed_step_ids, ["step-1"]);
    assert.match(evidence.limitation, /no external data source was accessed/);
  } finally { globalThis.fetch = originalFetch; }
});

test("autonomous coding sessions validate against the Worker allowlist before the runtime gate", async () => {
  const repository = "KUNDURUHIMANEESHREDDY/cloudpilot";
  const result = await runAgentWorker({
    CLOUDPILOT_CODING_ALLOWED_REPOSITORIES: repository,
  }, {
    id: "step-1", agent: "builder", tool: "coding_workspace",
    description: "Implement a bounded source change",
    acceptance_criteria: "The requested source change is complete",
    risk: "medium",
    tool_input: {
      operation: "autonomous_session", repository, branch: "main",
      max_turns: 4, budget_seconds: 90,
    },
  }, { objective: "Fix a bug" });
  assert.equal(result.status, "blocked");
  assert.match(result.error, /inference provider eligibility/);
});

test("autonomous coding session resumes a yielded segment with prior actions and a workspace adapter", async () => {
  const repository = "KUNDURUHIMANEESHREDDY/cloudpilot";
  const diff = "diff --git a/apps/api/src/index.ts b/apps/api/src/index.ts\n+export const value = 2;\n";
  const workspaceCalls = [];
  const prompts = [];
  const modelOutputs = [
    JSON.stringify({ done: false, summary: "List repository files", action: { operation: "list_files" } }),
    JSON.stringify({ done: false, summary: "Read the target source file", action: { operation: "read_file", path: "apps/api/src/index.ts" } }),
    JSON.stringify({
      done: false,
      summary: "Apply the focused source patch",
      action: {
        operation: "apply_patch",
        patch: [
          "diff --git a/apps/api/src/index.ts b/apps/api/src/index.ts",
          "--- a/apps/api/src/index.ts",
          "+++ b/apps/api/src/index.ts",
          "@@ -1 +1 @@",
          "-export const value = 1;",
          "+export const value = 2;",
        ].join("\n"),
      },
    }),
    JSON.stringify({ done: true, summary: "The requested source change is complete." }),
  ];
  const env = {
    ...nimEnv(),
    CLOUDPILOT_CODING_RUNTIME_ENABLED: "true",
    CLOUDPILOT_CODING_ALLOWED_REPOSITORIES: repository,
    CODING_WORKSPACES: {
      getByName(name) {
        assert.equal(name, "task-coding-1");
        return {
          async execute(input, context) {
            workspaceCalls.push({ input, context });
            switch (input.operation) {
              case "checkout":
                return { repository, branch: "main", base_sha: "a".repeat(40), checkout: "ready" };
              case "list_files":
                return { path: input.path, entries: [{ name: "apps", type: "directory" }], truncated: false };
              case "read_file":
                return { path: input.path, content: "export const value = 1;\n" };
              case "apply_patch":
                return { applied: true, changed_paths: ["apps/api/src/index.ts"], checkpoint: { saved: true } };
              case "diff":
                return {
                  diff,
                  diff_sha256: "d".repeat(64),
                  byte_length: new TextEncoder().encode(diff).byteLength,
                  changed_paths: ["apps/api/src/index.ts"],
                  truncated: false,
                };
              case "checkpoint":
                return { saved: true, saved_at: "2026-11-19T00:00:00.000Z" };
              default:
                throw new Error("Unexpected workspace operation: " + input.operation);
            }
          },
        };
      },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const userMessage = body.messages.find((message) => message.role === "user");
    prompts.push(JSON.parse(userMessage.content));
    const output = modelOutputs.shift();
    if (!output) throw new Error("Unexpected extra coding-model request");
    return streamedNimResponse(output);
  };
  const step = {
    id: "step-1",
    agent: "builder",
    tool: "coding_workspace",
    description: "Update the target source value",
    acceptance_criteria: "The target source value is changed and the exact diff is available",
    risk: "medium",
    tool_input: {
      operation: "autonomous_session",
      repository,
      branch: "main",
      max_turns: 3,
      budget_seconds: 60,
    },
  };
  const context = {
    objective: "Change the exported value from one to two",
    taskId: "task-coding-1",
    ownerId: "owner-123",
    codingSegmentAttempt: 1,
  };
  try {
    const first = await runAgentWorker(env, step, context);
    assert.equal(first.status, "yielded");
    const firstSegment = JSON.parse(first.result);
    assert.equal(firstSegment.status, "continuation_required");
    assert.equal(firstSegment.turns, 3);
    assert.equal(firstSegment.tests_run, false);
    assert.equal(firstSegment.checks_run, false);
    assert.deepEqual(firstSegment.recent_actions.map((item) => item.operation), [
      "list_files", "read_file", "apply_patch",
    ]);
    assert.equal(firstSegment.diff.diff_sha256, "d".repeat(64));

    const second = await runAgentWorker(env, step, {
      ...context,
      codingSegmentAttempt: 2,
      continuation: first.result,
    });
    assert.equal(second.status, "completed");
    const completed = JSON.parse(second.result);
    assert.equal(completed.status, "objective_satisfied");
    assert.equal(completed.turns, 1);
    assert.equal(completed.summary, "The requested source change is complete.");
    assert.deepEqual(completed.recent_actions.map((item) => item.operation), [
      "list_files", "read_file", "apply_patch",
    ]);
    assert.equal(modelOutputs.length, 0);
    assert.equal(prompts.length, 4);
    assert.equal(prompts[3].recent_workspace_actions.length, 3);
    assert.ok(workspaceCalls.some((item) => item.input.operation === "checkpoint"));
    assert.ok(workspaceCalls.every((item) => item.context.taskId === "task-coding-1"));
    assert.ok(workspaceCalls.every((item) => item.context.ownerId === "owner-123"));
    assert.ok(workspaceCalls.every((item) => item.context.stepId === "step-1"));
    assert.equal(workspaceCalls.some((item) => item.input.operation === "run_command"), false);
    assert.equal(workspaceCalls.some((item) => item.input.operation === "commit_push"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("all agent workers remain blocked before adapter execution when inference is disabled", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected network request"); };
  try {
    const cases = [
      { tool: "web_research", tool_input: { query: "CloudPilot autonomous agents" } },
      { tool: "repository_read", tool_input: { path: "README.md" } },
      { tool: "repository_write", risk: "high", tool_input: { path: "packages/example.ts", content: "export const x=1;", message: "Add example" } },
      { tool: "cloudflare_staging", risk: "high", tool_input: { environment: "staging" } },
      { tool: "telegram_notify", risk: "high", tool_input: { message: "Owner update" } },
    ];
    for (const item of cases) {
      const result = await runAgentWorker({}, {
        id: "step-1", agent: "operator", tool: item.tool, description: "test",
        acceptance_criteria: "test result", risk: item.risk || "low", tool_input: item.tool_input,
      }, { objective: "test" });
      assert.equal(result.status, "blocked", item.tool);
    }
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});
