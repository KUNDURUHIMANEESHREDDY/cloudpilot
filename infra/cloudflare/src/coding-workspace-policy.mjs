const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_PATCH_BYTES = 64 * 1024;
const MAX_COMMAND_ARGS = 32;
const MAX_COMMAND_ARG_LENGTH = 2048;
const ALLOWED_COMMANDS = new Set([
  "cat", "find", "git", "grep", "head", "jq", "ls", "rg", "sed", "sort", "tail", "wc",
]);
const READ_ONLY_GIT_COMMANDS = new Set([
  "branch", "ls-files", "ls-remote", "remote", "rev-parse", "status",
]);
const BLOCKED_GIT_COMMANDS = new Set([
  "add", "am", "apply", "branch", "checkout", "cherry-pick", "clean", "config",
  "clone", "commit", "fetch", "init", "merge", "pull", "push", "rebase",
  "reset", "restore", "revert", "switch", "tag", "update-index", "symbolic-ref",
]);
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
  const paths = [];
  for (const line of value.split(/\r?\n/)) {
    const match = /^(?:\+\+\+ b\/|--- a\/)(.+)$/.exec(line);
    if (match && match[1] !== "/dev/null") paths.push(validateWorkspacePath(match[1]));
  }
  if (!paths.length) throw new Error("Patch must contain at least one safe file path");
  return { patch: value, paths: [...new Set(paths)] };
}

export function validateCodingCommand(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_COMMAND_ARGS
      || raw.some((part) => typeof part !== "string" || !part || part.length > MAX_COMMAND_ARG_LENGTH || part.includes("\0"))) {
    throw new Error("Command must be an argv array of 1–32 bounded string arguments");
  }
  const [binary, ...args] = raw;
  if (!ALLOWED_COMMANDS.has(binary) || binary.includes("/")) {
    throw new Error("Command executable is not in the coding runtime allowlist");
  }
  if (["sh", "bash", "dash", "zsh", "cmd", "powershell"].includes(binary)
      || args.some((arg) => arg === "-c" || arg === "--command" || arg.includes("&&") || arg.includes("||") || arg.includes(";"))) {
    throw new Error("Shell execution and command chaining are not available in the coding runtime");
  }
  if (binary === "git") {
    if (!args.length || args[0].startsWith("-") || !READ_ONLY_GIT_COMMANDS.has(args[0])
        || BLOCKED_GIT_COMMANDS.has(args[0])) {
      throw new Error("Only explicitly allowlisted read-only Git commands are available in coding sessions");
    }
    if (args.some((arg) => arg === "--ext-diff" || arg === "--textconv" || arg === "--no-index"
        || arg === "--exec" || arg === "-c" || arg.startsWith("--config-env"))) {
      throw new Error("Git external execution and alternate configuration options are disabled");
    }
    if (args[0] === "branch" && !(args.length === 2 && args[1] === "--show-current")) {
      throw new Error("Only the current branch name may be inspected with Git");
    }
    if (args[0] === "remote" && !(args.length === 3 && args[1] === "get-url" && args[2] === "origin")) {
      throw new Error("Only the configured Git origin URL may be inspected");
    }
    if (args[0] === "rev-parse" && !["HEAD", "--is-inside-work-tree", "--show-toplevel"].includes(args[1])) {
      throw new Error("Git revision inspection is restricted to the current workspace");
    }
    if (args[0] === "ls-remote" && args[1] !== "origin") {
      throw new Error("Only the configured GitHub origin may be inspected");
    }
    if (args[0] === "status" && args.some((arg) => !["status", "--short", "--branch", "--porcelain"].includes(arg))) {
      throw new Error("Only safe Git status output is available");
    }
  }
  if (binary === "find" && args.some((arg) => ["-exec", "-execdir", "-delete", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf"].includes(arg) || arg.startsWith("-exec") || arg.startsWith("-ok"))) {
    throw new Error("Find may inspect paths but cannot execute commands or delete files");
  }
  if (binary === "rg" && args.some((arg) => ["--hidden", "--no-ignore", "-u", "-uu", "-uuu"].includes(arg) || arg.startsWith("--pre"))) {
    throw new Error("Recursive hidden-file scanning and external preprocessors are disabled");
  }
  if (binary === "grep" && args.some((arg) => ["-r", "-R", "--recursive"].includes(arg))) {
    throw new Error("Recursive grep is disabled; use explicit safe workspace paths");
  }
  if (binary === "jq" && args.includes("--run-tests")) {
    throw new Error("jq test execution is disabled in coding sessions");
  }
  if (binary === "sed" && args.some((arg) => arg.startsWith("-i") || arg.startsWith("--in-place"))) {
    throw new Error("In-place file editing is disabled; use the approved patch operation");
  }
  if (binary === "sort" && args.some((arg) => arg.startsWith("-o") || arg.startsWith("--output"))) {
    throw new Error("Sort output-file writes are disabled; use the approved patch operation");
  }
  if (args.some((arg) => {
    const pathPart = arg.includes(":") ? arg.slice(arg.indexOf(":") + 1) : arg;
    return arg.startsWith("/") || arg.includes("\\\\")
      || /(?:^|\\/)\\.\\.(?:\\/|$)/.test(arg)
      || SENSITIVE_PATH.test(arg) || SENSITIVE_PATH.test(pathPart)
      || /(?:^|\\/)\\.ssh(?:\\/|$)|(?:^|\\/)\\.git(?:\\/|$)/.test(pathPart);
  })) {
    throw new Error("Command arguments cannot reference absolute, traversal, Git metadata or sensitive credential paths");
  }
  const joined = raw.join(" ").toLowerCase();
  if (/\b(test|tests|pytest|vitest|jest|mocha|check|lint|typecheck|build|unittest)\b/.test(joined)
      || (binary === "git" && args[0] === "diff" && args.includes("--check"))) {
    throw new Error("Verification, test, build, and dependency-install commands are disabled by the current coding-session policy");
  }
  return [...raw];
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
  if (operation === "status" || operation === "diff" || operation === "checkpoint") return { operation };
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
  maxCommandSeconds: 90,
  maxSessionSeconds: 210,
  maxContinuationSegments: 9,
  testsEnabled: false,
  checksEnabled: false,
  directPushRequiresConsumedOwnerApproval: true,
});
