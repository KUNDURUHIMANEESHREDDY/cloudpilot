import { ApprovalStore } from "../../../packages/storage/src/approvals.js";
import { ToolGateway } from "../../../packages/security/src/tool-gateway.js";
import { GitHubAppClient } from "../../../packages/github/src/app-client.js";
import { registerGitHubTools } from "../../../packages/github/src/tools.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required for GitHub engineering runtime");
  return value.trim();
}

export function createGitHubRuntime(): { client: GitHubAppClient; gateway: ToolGateway; close: () => Promise<void> } {
  const databaseUrl = required("DATABASE_URL");
  const allowlist = required("GITHUB_REPOSITORY_ALLOWLIST").split(",").map((value) => value.trim()).filter(Boolean);
  const approvals = new ApprovalStore(databaseUrl);
  try {
    const client = new GitHubAppClient({
      appId: required("GITHUB_APP_ID"),
      installationId: required("GITHUB_APP_INSTALLATION_ID"),
      privateKeyPem: required("GITHUB_APP_PRIVATE_KEY"),
      repositoryAllowlist: allowlist,
      ...(process.env.GITHUB_REPOSITORY_CREATE_TOKEN ? { repositoryCreationToken: process.env.GITHUB_REPOSITORY_CREATE_TOKEN } : {}),
      ...(process.env.GITHUB_REPOSITORY_OWNER ? { repositoryOwner: process.env.GITHUB_REPOSITORY_OWNER } : {})
    });
    const gateway = new ToolGateway(databaseUrl, approvals);
    registerGitHubTools(gateway, client);
    return {
      client, gateway,
      close: async () => { await gateway.close(); await approvals.close(); }
    };
  } catch (error) {
    void approvals.close();
    throw error;
  }
}
