import { randomUUID } from "node:crypto";
import type { AgentDefinition } from "../../contracts/src/index.js";
import type { AgentExecutionContext, AgentExecutor } from "./coordinator.js";
import type { ProviderRouter } from "../../providers/src/router.js";
import type { ToolGateway } from "../../security/src/tool-gateway.js";
import { summarizeToolEvidence } from "./output-quality.js";

interface AgentReply {
  type: "tool_call" | "final" | "delegate";
  capability?: string;
  input?: Record<string, unknown>;
  result?: unknown;
  delegateTo?: string;
  objective?: string;
  capabilities?: string[];
  risk?: string;
}

export const TOOL_CONTRACT = [
  "You complete the assigned objective using only the exact capabilities listed in the task step.",
  "Every real-world action must be a tool call. Never invent repository contents, tool results, test results, prices, approvals, or deployments.",
  "The tool gateway independently enforces repository allowlists, private-repository policy, zero-spend policy, capability grants and human approvals.",
  "If a tool reports that owner approval is required, the task pauses. Do not simulate the action.",
  "You may delegate a bounded subtask to another configured agent by returning {\"type\":\"delegate\",\"delegateTo\":\"agent-id\",\"objective\":\"...\",\"capabilities\":[\"exact.capability\"],\"risk\":\"low\"}. Delegation is only permitted inside this step's own capability grant and risk level; the coordinator rejects escalation, cycles and excessive depth.",
  "If blocked by missing access, missing evidence, approval, configuration, or tests, report that explicitly in the final result.",
  "Return only JSON with double-quoted keys: {\"type\":\"tool_call\",\"capability\":\"exact.capability\",\"input\":{...}}, {\"type\":\"delegate\",...} or {\"type\":\"final\",\"result\":{...}}.",
  "Do not include credentials, tokens, private keys, or other secrets in tool inputs or final output."
].join("\n");

export class GenericAgentExecutor implements AgentExecutor {
  readonly agentId: string;
  readonly #definition: AgentDefinition;
  readonly #providers: ProviderRouter;
  readonly #tools: ToolGateway;
  readonly #maxToolCalls: number;

  constructor(definition: AgentDefinition, providers: ProviderRouter, tools: ToolGateway, maxToolCalls = 10) {
    if (!definition.id.trim()) throw new Error("Agent definition ID is required");
    if (definition.capabilities.length === 0) throw new Error("Agent must declare at least one capability");
    if (!Number.isInteger(maxToolCalls) || maxToolCalls < 1 || maxToolCalls > 20) throw new Error("maxToolCalls must be between 1 and 20");
    this.agentId = definition.id;
    this.#definition = definition;
    this.#providers = providers;
    this.#tools = tools;
    this.#maxToolCalls = maxToolCalls;
  }

  async execute(context: AgentExecutionContext): Promise<unknown> {
    if (context.signal.aborted) throw context.signal.reason ?? new Error("Agent execution cancelled");
    if (context.step.capabilities.some((capability) => !this.#definition.capabilities.includes(capability))) {
      throw new Error("Execution step exceeds this agent's declared capability grants");
    }
    const actor = {
      ownerId: context.ownerId,
      actorId: this.agentId,
      agentId: this.agentId,
      capabilities: context.step.capabilities
    };
    const resumed = await this.#tools.resumeApproved(actor, context.taskId, context.step.id, context.signal);
    const history: Array<{ capability: string; output: unknown }> = resumed.map((item) => ({
      capability: "approved-action-resume",
      output: item.output
    }));
    const systemPrompt = [
      "You are the " + this.#definition.name + " in CloudPilot's " + this.#definition.department + " department.",
      this.#definition.systemPrompt ?? "",
      TOOL_CONTRACT
    ].filter(Boolean).join("\n");
    for (let turn = 0; turn < this.#maxToolCalls; turn += 1) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("Agent execution cancelled");
      const response = await this.#providers.complete({
        systemPrompt,
        input: JSON.stringify({
          taskId: context.taskId,
          agentId: this.agentId,
          objective: context.step.objective,
          risk: context.step.risk,
          allowedCapabilities: context.step.capabilities,
          dependencyResults: context.dependencyResults,
          previousToolResults: history
        }),
        maxOutputTokens: 5000,
        estimatedCostInr: 0
      });
      let reply: unknown;
      try { reply = JSON.parse(response.output); }
      catch { throw new Error("Agent returned invalid JSON; no tool action was executed"); }
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new Error("Agent response must be a JSON object");
      const parsed = reply as AgentReply;
      if (parsed.type === "final") {
        return { agentId: this.agentId, provider: response.provider, model: response.model, toolCalls: history.length, toolEvidence: summarizeToolEvidence(history), result: parsed.result ?? null };
      }
      if (parsed.type === "delegate") {
        if (!context.delegation) throw new Error("Agent attempted to delegate but delegation is not available in this execution context");
        if (typeof parsed.delegateTo !== "string" || typeof parsed.objective !== "string" || !Array.isArray(parsed.capabilities) || typeof parsed.risk !== "string") {
          throw new Error("Agent delegation reply does not match the delegation schema");
        }
        const delegated = await context.delegation.delegate({
          delegateTo: parsed.delegateTo,
          objective: parsed.objective,
          capabilities: parsed.capabilities,
          risk: parsed.risk as import("../../contracts/src/index.js").RiskLevel
        });
        const serialized = JSON.stringify(delegated) ?? "null";
        if (serialized.length > 100000) throw new Error("Delegated result exceeds the agent context limit");
        history.push({ capability: "agent.delegation:" + parsed.delegateTo, output: delegated });
        if (history.length > 12) history.shift();
        continue;
      }
      if (parsed.type !== "tool_call" || typeof parsed.capability !== "string" || !parsed.input || typeof parsed.input !== "object" || Array.isArray(parsed.input)) {
        throw new Error("Agent response does not match the tool-call schema");
      }
      if (!context.step.capabilities.includes(parsed.capability)) throw new Error("Agent attempted a tool outside its step capability grant");
      const output = await this.#tools.invoke({
        actor,
        capability: parsed.capability,
        input: parsed.input,
        correlationId: randomUUID(),
        taskId: context.taskId,
        stepId: context.step.id,
        signal: context.signal
      });
      const serialized = JSON.stringify(output) ?? "null";
      if (serialized.length > 100000) throw new Error("Tool output exceeds the agent context limit");
      history.push({ capability: parsed.capability, output });
      if (history.length > 12) history.shift();
    }
    throw new Error("Agent reached its tool-call limit without completing the objective");
  }
}
