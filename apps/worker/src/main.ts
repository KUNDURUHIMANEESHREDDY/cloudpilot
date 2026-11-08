import { PostgresTaskStore } from "../../../packages/storage/src/postgres.js";
import { OperationsAgentExecutor } from "../../../packages/agents/src/operations-executor.js";
import { GitHubEngineeringAgentExecutor } from "../../../packages/agents/src/github-engineering-executor.js";
import { PlannedTaskExecutor } from "../../../packages/agents/src/task-executor.js";
import { TaskWorker } from "../../../packages/orchestrator/src/worker.js";
import { createProviderRuntime } from "./provider-runtime.js";
import { createGitHubRuntime } from "./github-runtime.js";
import { createResearchRuntime } from "./research-runtime.js";
import { ResearchAgentExecutor } from "../../../packages/agents/src/research-executor.js";
import { InnovationAgentExecutor } from "../../../packages/agents/src/innovation-executor.js";
import type { AgentExecutor } from "../../../packages/agents/src/coordinator.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const providerRuntime = createProviderRuntime();
const store = new PostgresTaskStore(databaseUrl);
const operations = new OperationsAgentExecutor(databaseUrl,providerRuntime.router);
let githubRuntime: ReturnType<typeof createGitHubRuntime> | undefined;
let researchRuntime: ReturnType<typeof createResearchRuntime> | undefined;

function hasAnyGitHubConfig(): boolean {
  return ["GITHUB_APP_ID","GITHUB_APP_INSTALLATION_ID","GITHUB_APP_PRIVATE_KEY"]
    .some((key) => Boolean(process.env[key]?.trim()));
}
function hasCompleteGitHubConfig(): boolean {
  return ["GITHUB_APP_ID","GITHUB_APP_INSTALLATION_ID","GITHUB_APP_PRIVATE_KEY","GITHUB_REPOSITORY_ALLOWLIST"]
    .every((key) => Boolean(process.env[key]?.trim()));
}
function hasAnyResearchConfig(): boolean {
  return ["TAVILY_API_KEY"]
    .some((key) => Boolean(process.env[key]?.trim()));
}

const controller = new AbortController();
process.on("SIGINT", () => controller.abort(new Error("SIGINT")));
process.on("SIGTERM", () => controller.abort(new Error("SIGTERM")));

try {
  const executors: AgentExecutor[] = [operations];
  if (hasAnyGitHubConfig()) {
    if (!hasCompleteGitHubConfig()) throw new Error("GitHub App configuration is partial; provide all required values or leave all unset");
    githubRuntime = createGitHubRuntime();
    executors.push(
      new GitHubEngineeringAgentExecutor("engineering-lead", providerRuntime.router, githubRuntime.gateway),
      new GitHubEngineeringAgentExecutor("software-engineer", providerRuntime.router, githubRuntime.gateway),
      new GitHubEngineeringAgentExecutor("quality-engineer", providerRuntime.router, githubRuntime.gateway)
    );
  }
  if (hasAnyResearchConfig()) {
    researchRuntime = createResearchRuntime();
    executors.push(new ResearchAgentExecutor(providerRuntime.router,researchRuntime.gateway));
  }
  if (researchRuntime && githubRuntime && process.env.GITHUB_REPOSITORY_CREATE_TOKEN?.trim()) {
    executors.push(new InnovationAgentExecutor(providerRuntime.router,researchRuntime.gateway,githubRuntime.gateway));
  }
  const executor = new PlannedTaskExecutor({ store, providers: providerRuntime.router, executors, globalConcurrency: 6 });
  const worker = new TaskWorker(store, executor, {
    workerId: process.env.CLOUDPILOT_WORKER_ID?.trim() || "cloudpilot-worker-" + process.pid,
    leaseSeconds: 90,
    idlePollMs: 1500,
    retryDelaySeconds: 45
  });
  process.stdout.write(JSON.stringify({ event: "worker_started", departments: executor.supportedDepartments, githubEnabled: Boolean(githubRuntime), researchEnabled: Boolean(researchRuntime), innovationEnabled: Boolean(researchRuntime && githubRuntime && process.env.GITHUB_REPOSITORY_CREATE_TOKEN?.trim()) }) + "\n");
  await worker.run(controller.signal);
} catch (error) {
  process.stderr.write(JSON.stringify({ event: "worker_stopped_with_error", message: error instanceof Error ? error.message : "unknown" }) + "\n");
  process.exitCode = 1;
} finally {
  await Promise.allSettled([
    store.close(),
    operations.close(),
    providerRuntime.close(),
    ...(githubRuntime ? [githubRuntime.close()] : []),
    ...(researchRuntime ? [researchRuntime.close()] : [])
  ]);
}
