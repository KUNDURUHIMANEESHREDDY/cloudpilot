const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_PATCH_BYTES = 64 * 1024;
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|credentials?|secrets?)(?:\/|$)|(?:^|\/)(?:id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx))$/i;
const SECRET_PATTERN = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|[0-9]{8,12}:[A-Za-z0-9_-]{30,})/;

export function codingRepositoryAllowlist(env = {}) {
  const raw = typeof env.CLOUDPILOT_CODING_ALLOWED_REPOSITORIES === "string"
    ? env.CLOUDPILOT_CODING_ALLOWED_REPOSITORIES
    : "";
  return new Set(raw.split(",").map((value) => value.trim()).filter(Boolean));
}

export function validateCodingRepository(value, env = {}) {
  if (typeof value !== "string" || !REPOSITORY_PATTERN.test(value) || value.includes("..")) {
    throw new Error("Coding repository must be an exact owner/repository identifier");
  }
  if (!codingRepositoryAllowlist(env).has(value)) {
    throw new Error("Coding repository is not present in CLOUDPILOT_CODING_ALLOWED_REPOSITORIES");
  }
  return value;
}

export function validateWorkspacePath(value) {
  if (typeof value !== "string" || !value || value.length > 240
      || value.includes("\\") || value.includes("\0") || value.startsWith("/")) {
    throw new Error("Workspace path must be a bounded relative path");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Workspace path contains an unsafe path segment");
  }
  if (SENSITIVE_PATH.test(value) || PROTECTED_PATH.test(value) || parts.includes(".git") || parts.includes(".ssh")) {
    throw new Error("Workspace path is protected and cannot be read or changed by the coding agent");
  }
  return value;
}

export function validateCodingPatch(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Patch must be a non-empty unified diff");
  if (new TextEncoder().encode(value).byteLength > MAX_PATCH_BYTES) throw new Error("Patch exceeds the 64 KiB limit");
  if (SECRET_PATTERN.test(value)) throw new Error("Patch contains credential-like content and was rejected");
  if (/^(?:new file mode|old mode|new mode) 120000$/m.test(value)) {
    throw new Error("Symbolic-link changes are not permitted in coding patches");
  }
  const paths = [];
  for (const line of value.split(/\\r?\\n/)) {
    const fileHeaders = /^(?:\\+\\+\\+ b\\/|--- a\\/|rename from |rename to |copy from |copy to )(.+)$/.exec(line);
    if (fileHeaders && fileHeaders[1] !== "/dev/null") paths.push(validateWorkspacePath(fileHeaders[1]));
    const gitHeaders = /^diff --git a\\/(.+) b\\/(.+)$/.exec(line);
    if (gitHeaders) {
      paths.push(validateWorkspacePath(gitHeaders[1]));
      paths.push(validateWorkspacePath(gitHeaders[2]));
    }
  }
  if (!paths.length) throw new Error("Patch must contain at least one safe file path");
  return { patch: value, paths: [...new Set(paths)] };
}

export function validateCodingOperation(raw, env = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Coding workspace input must be an object");
  const operation = raw.operation;
  if (operation === "checkout") {
    const branch = raw.branch === undefined ? "main" : raw.branch;
    if (branch !== "main") throw new Error("Coding runtime checkout is restricted to main");
    return { operation, repository: validateCodingRepository(raw.repository, env), branch };
  }
  if (operation === "autonomous_session") {
    const branch = raw.branch === undefined ? "main" : raw.branch;
    if (branch !== "main") throw new Error("Coding runtime sessions are restricted to main");
    const maxTurns = raw.max_turns === undefined ? 6 : raw.max_turns;
    const budgetSeconds = raw.budget_seconds === undefined ? 200 : raw.budget_seconds;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 8) {
      throw new Error("Coding session max_turns must be between 1 and 8");
    }
    if (!Number.isInteger(budgetSeconds) || budgetSeconds < 30 || budgetSeconds > 210) {
      throw new Error("Coding session budget_seconds must be between 30 and 210");
    }
    return {
      operation,
      repository: validateCodingRepository(raw.repository, env),
      branch,
      max_turns: maxTurns,
      budget_seconds: budgetSeconds,
    };
  }
  if (operation === "status" || operation === "diff" || operation === "checkpoint") return { operation };\n  if (operation === "list_files") {\n    const path = raw.path === undefined ? "." : raw.path;\n    return { operation, path: path === "." ? "." : validateWorkspacePath(path) };\n  }
  if (operation === "read_file") return { operation, path: validateWorkspacePath(raw.path) };
  if (operation === "apply_patch") return { operation, ...validateCodingPatch(raw.patch) };
  if (operation === "run_command") {
    const timeoutSeconds = raw.timeout_seconds === undefined ? 45 : raw.timeout_seconds;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 90) {
      throw new Error("Coding commands are limited to 1–90 seconds");
    }
    return { operation, command: validateCodingCommand(raw.command), timeout_seconds: timeoutSeconds };
  }
  if (operation === "commit_push") {
    const message = typeof raw.message === "string" ? raw.message.trim() : "";
    if (message.length < 5 || message.length > 120 || SECRET_PATTERN.test(message)) {
      throw new Error("Commit message must be 5–120 characters and contain no credential-like content");
    }
    if (raw.branch !== undefined && raw.branch !== "main") throw new Error("Coding runtime pushes are restricted to main");
    const expectedDiffSha256 = typeof raw.expected_diff_sha256 === "string" ? raw.expected_diff_sha256 : "";
    if (!/^[a-f0-9]{64}$/i.test(expectedDiffSha256)) {
      throw new Error("Push approval must bind to the SHA-256 of the exact reviewed staged diff");
    }
    return { operation, message, branch: "main", expected_diff_sha256: expectedDiffSha256.toLowerCase() };
  }
  throw new Error("Unsupported coding workspace operation");
}

export function containsCredentialLikeContent(value) {
  return typeof value === "string" && SECRET_PATTERN.test(value);
}

export const CODING_WORKSPACE_POLICY = Object.freeze({
  branch: "main",
  maxPatchBytes: MAX_PATCH_BYTES,
  maxSessionSeconds: 210,
  maxContinuationSegments: 9,
  testsEnabled: false,
  checksEnabled: false,
  directPushRequiresConsumedOwnerApproval: true,
});
