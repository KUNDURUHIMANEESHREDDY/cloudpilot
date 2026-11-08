import type { AgentDefinition } from "../../contracts/src/index.js";

/** Static role catalogue only. Runtime scheduling, delegation and model execution are not implemented here. */
export const AGENT_CATALOGUE: readonly AgentDefinition[] = Object.freeze([
  { id: "org-orchestrator", name: "Organization Orchestrator", department: "orchestration", capabilities: ["task.plan", "task.delegate", "task.evaluate"], maxConcurrentTasks: 4 },
  { id: "engineering-lead", name: "Engineering Lead", department: "engineering", capabilities: ["github.issues.read", "github.issue.create", "github.file.read", "github.pr.read", "github.pr.files.read", "github.pr.merge", "engineering.plan", "review.coordinate"], maxConcurrentTasks: 2 },
  { id: "software-engineer", name: "Software Engineer", department: "engineering", capabilities: ["github.file.read", "github.file.write", "github.branch.create", "github.pr.create", "workspace.read", "workspace.write", "test.run"], maxConcurrentTasks: 3 },
  { id: "quality-engineer", name: "Quality Engineer", department: "engineering", capabilities: ["github.pr.read", "github.pr.files.read", "github.pr.review", "test.run", "test.review", "security.scan"], maxConcurrentTasks: 2 },
  { id: "product-researcher", name: "Product Researcher", department: "intelligence", capabilities: ["research.search", "opportunity.score"], maxConcurrentTasks: 3 },
  { id: "innovation-architect", name: "Innovation Architect", department: "innovation", capabilities: ["research.search", "opportunity.score", "project.quality.evaluate", "github.repo.create", "github.file.write", "github.file.read", "github.pr.create", "idea.synthesize", "project.specify"], maxConcurrentTasks: 2 },
  { id: "site-reliability-engineer", name: "Site Reliability Engineer", department: "operations", capabilities: ["system.observe", "incident.analyze", "recovery.propose"], maxConcurrentTasks: 2 },
  { id: "security-officer", name: "Security Officer", department: "security", capabilities: ["policy.review", "security.audit", "approval.recommend"], maxConcurrentTasks: 1 }
]);

export function getAgentDefinition(id: string): AgentDefinition | undefined {
  return AGENT_CATALOGUE.find((agent) => agent.id === id);
}
