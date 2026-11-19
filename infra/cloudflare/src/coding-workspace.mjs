import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { githubInstallationTokenForRepository } from "./tool-adapters.mjs";
import {
  containsCredentialLikeContent,
  validateCodingOperation,
  validateCodingRepository,
  validateWorkspacePath,
} from "./coding-workspace-policy.mjs";

const WORKSPACE_ROOT = "/workspace/project";
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
const SNAPSHOT_KEY = "coding_workspace_snapshot";
const METADATA_KEY = "coding_workspace_metadata";
const MAX_OUTPUT_BYTES = 64 * 1024;
const GITHUB_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|credentials?|secrets?)(?:\/|$)|(?:^|\/)(?:id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx))$/i;

function text(value, max = MAX_OUTPUT_BYTES) {
  const bytes = value || new Uint8Array();
  if (bytes.byteLength > max) {
    return new TextDecoder().decode(bytes.subarray(0, max)) + "\n[output truncated]";
  }
  return new TextDecoder().decode(bytes);
}

function nowIso() {
  return new Date().toISOString();
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function requireTaskContext(context) {
  for (const field of ["taskId", "ownerId", "stepId"]) {
    if (typeof context?.[field] !== "string" || !context[field].trim() || context[field].length > 120) {
      throw new Error("Coding workspace is missing its owner-scoped task execution context");
    }
  }
  return context;
}

function credentialLikeDiff(diff) {
  return containsCredentialLikeContent(diff)
    || /(?:^|\n)\+[^\n]*(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S+/i.test(diff);
}

async function inspectReceivePackCommands(request) {
  const reader = request.clone().body?.getReader();
  if (!reader) throw new Error("Git push request has no command stream");
  let buffer = new Uint8Array();
  let ended = false;
  const ensure = async (length) => {
    while (buffer.length < length && !ended) {
      const next = await reader.read();
      ended = next.done;
      if (next.value?.length) {
        if (buffer.length + next.value.length > 8192) {
          const remaining = Math.max(0, 8192 - buffer.length);
          const chunk = next.value.subarray(0, remaining);
          const merged = new Uint8Array(buffer.length + chunk.length);
          merged.set(buffer);
          merged.set(chunk, buffer.length);
          buffer = merged;
        } else {
          const merged = new Uint8Array(buffer.length + next.value.length);
          merged.set(buffer);
          merged.set(next.value, buffer.length);
          buffer = merged;
        }
      }
    }
    return buffer.length >= length;
  };
  const take = (length) => {
    const value = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return value;
  };
  const commands = [];
  try {
    for (;;) {
      if (!(await ensure(4))) throw new Error("Git push command stream ended before its flush packet");
      const header = new TextDecoder().decode(take(4));
      if (!/^[0-9a-f]{4}$/.test(header)) throw new Error("Git push contains an invalid packet-line header");
      const packetLength = Number.parseInt(header, 16);
      if (packetLength === 0) break;
      if (packetLength < 4 || packetLength > 4096) throw new Error("Git push command packet length is invalid");
      if (!(await ensure(packetLength - 4))) throw new Error("Git push command packet is truncated");
      const payload = new TextDecoder().decode(take(packetLength - 4));
      const command = payload.split("\0", 1)[0].trim();
      const fields = command.split(/\s+/);
      if (fields.length !== 3 || !/^[a-f0-9]{40}$/i.test(fields[0])
          || !/^[a-f0-9]{40}$/i.test(fields[1]) || !/^refs\//.test(fields[2])) {
        throw new Error("Git push command did not contain one canonical ref update");
      }
      commands.push({ oldSha: fields[0], newSha: fields[1], ref: fields[2] });
      if (commands.length > 1) throw new Error("Multi-ref Git pushes are not permitted");
    }
    return commands;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class GitHubGateway extends WorkerEntrypoint {
  async fetch(request) {
    const repository = this.ctx.props?.repository;
    const sessionId = this.ctx.props?.sessionId;
    if (typeof repository !== "string" || typeof sessionId !== "string" || !this.env.DB) {
      return new Response("Forbidden", { status: 403 });
    }
    let url;
    try { url = new URL(request.url); } catch { return new Response("Bad request", { status: 400 }); }
    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || url.hash) {
      return new Response("Forbidden", { status: 403 });
    }

    let expected;
    try {
      expected = validateCodingRepository(repository, this.env);
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    const [owner, name] = expected.split("/");
    const prefix = "/" + owner + "/" + name + ".git";
    const suffix = url.pathname.slice(prefix.length);
    if (!url.pathname.startsWith(prefix + "/")) return new Response("Forbidden", { status: 403 });

    const service = url.searchParams.get("service");
    const uploadDiscovery = request.method === "GET" && suffix === "/info/refs" && service === "git-upload-pack";
    const uploadPack = request.method === "POST" && suffix === "/git-upload-pack";
    const receiveDiscovery = request.method === "GET" && suffix === "/info/refs" && service === "git-receive-pack";
    const receivePack = request.method === "POST" && suffix === "/git-receive-pack";
    if (!(uploadDiscovery || uploadPack || receiveDiscovery || receivePack)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (receiveDiscovery || receivePack) {
      const now = nowIso();
      const permit = await this.env.DB.prepare(
        "SELECT s.push_authorized_until,s.push_approval_id,s.push_action_hash,s.push_step_id,s.push_commit_sha," +
        "a.status AS approval_status,a.action_hash AS approval_hash,a.owner_id AS approval_owner " +
        "FROM coding_sessions s JOIN orchestrator_step_approvals a ON a.id=s.push_approval_id " +
        "WHERE s.task_id=? AND s.repository=? AND s.push_authorized_until>? " +
        "AND a.task_id=s.task_id AND a.step_id=s.push_step_id AND a.status='consumed' " +
        "AND a.action_hash=s.push_action_hash AND a.owner_id=s.owner_id"
      ).bind(sessionId, expected, now).first();
      if (!permit || permit.approval_status !== "consumed" || permit.approval_hash !== permit.push_action_hash) {
        return new Response("Push requires a current consumed owner approval", { status: 403 });
      }
      if (receivePack) {
        let commands;
        try { commands = await inspectReceivePackCommands(request); }
        catch { return new Response("Git push command could not be verified", { status: 400 }); }
        if (commands.length !== 1 || commands[0].ref !== "refs/heads/main"
            || commands[0].newSha !== permit.push_commit_sha || /^0+$/.test(commands[0].newSha)) {
          return new Response("Only the owner-approved commit can be pushed to refs/heads/main", { status: 403 });
        }
        const consumed = await this.env.DB.prepare(
          "UPDATE coding_sessions SET push_authorized_until=NULL,push_approval_id=NULL,push_action_hash=NULL,push_step_id=NULL,push_commit_sha=NULL,updated_at=? " +
          "WHERE task_id=? AND repository=? AND push_authorized_until>? AND push_approval_id=? AND push_action_hash=? AND push_step_id=? AND push_commit_sha=? " +
          "AND EXISTS (SELECT 1 FROM orchestrator_step_approvals a WHERE a.id=coding_sessions.push_approval_id " +
          "AND a.task_id=coding_sessions.task_id AND a.step_id=coding_sessions.push_step_id AND a.owner_id=coding_sessions.owner_id " +
          "AND a.status='consumed' AND a.action_hash=coding_sessions.push_action_hash)"
        ).bind(nowIso(), sessionId, expected, now, permit.push_approval_id, permit.push_action_hash,
          permit.push_step_id, permit.push_commit_sha).run();
        if (Number(consumed?.meta?.changes || 0) !== 1) {
          return new Response("Git push approval was already used or expired", { status: 403 });
        }
      }
    }

    let token;
    try {
      token = (await githubInstallationTokenForRepository(this.env, expected)).token;
    } catch {
      return new Response("GitHub repository authorization is unavailable", { status: 503 });
    }
    let upstream;
    try {
      upstream = new Request(url, request);
      upstream.headers.set("authorization", "Basic " + btoa("x-access-token:" + token));
      upstream.headers.set("user-agent", "CloudPilot-Coding-Runtime/1.0");
      upstream.headers.delete("cookie");
      upstream.headers.delete("proxy-authorization");
    } catch {
      return new Response("Invalid Git transport request", { status: 400 });
    }
    try {
      const response = await fetch(upstream, { redirect: "manual" });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        return new Response("GitHub redirects are not forwarded by the credential gateway", { status: 502 });
      }
      return response;
    } catch {
      return new Response("GitHub transport failed", { status: 502 });
    }
  }
}

export class CodingWorkspace extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
    }
  }

  async ensureContainer(repository, sessionId) {
    const container = this.ctx.container;
    if (!container) throw new Error("Coding workspace container is unavailable");
    await container.interceptOutboundHttps(
      "github.com",
      this.ctx.exports.GitHubGateway({ props: { repository, sessionId } }),
    );
    if (container.running) {
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      return container;
    }
    const snapshot = await this.ctx.storage.get(SNAPSHOT_KEY);
    const image = container.images?.coding;
    if (!image) throw new Error("The coding container image is not configured in Wrangler");
    container.start({
      image,
      instance: "standard-1",
      enableInternet: false,
      ...(snapshot ? { containerSnapshot: snapshot } : {}),
    });
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    return container;
  }

  async run(container, command, options = {}) {
    const process = await container.exec(command, {
      cwd: options.cwd || WORKSPACE_ROOT,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSL_CAINFO: GITHUB_CA,
        NODE_EXTRA_CA_CERTS: GITHUB_CA,
        HOME: "/tmp",
        ...(options.env || {}),
      },
    });
    const output = await process.output();
    const stdout = text(output.stdout, options.maxOutputBytes || MAX_OUTPUT_BYTES);
    const stderr = text(output.stderr, 12000);
    if (output.exitCode !== 0) {
      throw new Error(
        "Coding workspace command failed (exit " + String(output.exitCode) + "): " +
        (stderr || stdout).slice(0, 1200),
      );
    }
    return { exitCode: output.exitCode, stdout, stderr };
  }

  async runBounded(container, command, timeoutSeconds, options = {}) {
    return this.run(container, [
      "timeout", "--signal=TERM", "--kill-after=5", String(timeoutSeconds), ...command,
    ], options);
  }

  async checkpoint(container, taskId) {
    const snapshot = await container.snapshotContainer({});
    await this.ctx.storage.put(SNAPSHOT_KEY, snapshot);
    const metadata = await this.ctx.storage.get(METADATA_KEY) || {};
    await this.ctx.storage.put(METADATA_KEY, { ...metadata, taskId, snapshotAt: nowIso() });
    await this.env.DB.prepare(
      "UPDATE coding_sessions SET snapshot_count=snapshot_count+1,snapshot_saved_at=?,updated_at=? WHERE task_id=?"
    ).bind(nowIso(), nowIso(), taskId).run();
    return { saved: true, saved_at: nowIso() };
  }

  async assertTaskAccess(context, repository, create = false) {
    const { taskId, ownerId } = requireTaskContext(context);
    const task = await this.env.DB.prepare(
      "SELECT t.id,t.owner_id,t.status,a.status AS approval_status,p.status AS plan_status " +
      "FROM tasks t JOIN task_approvals a ON a.task_id=t.id JOIN execution_plans p ON p.task_id=t.id " +
      "WHERE t.id=? AND t.owner_id=? AND a.owner_id=?"
    ).bind(taskId, ownerId, ownerId).first();
    if (!task || task.approval_status !== "approved" || task.plan_status !== "approved"
        || !["running", "awaiting_provider"].includes(task.status)) {
      throw new Error("Coding workspace access requires this owner's approved, active task and approved plan");
    }
    let session = await this.env.DB.prepare("SELECT * FROM coding_sessions WHERE task_id=?").bind(taskId).first();
    if (!session && create) {
      const now = nowIso();
      await this.env.DB.prepare(
        "INSERT OR IGNORE INTO coding_sessions (task_id,owner_id,repository,branch,status,created_at,updated_at) VALUES (?,?,?,'main','active',?,?)"
      ).bind(taskId, ownerId, repository, now, now).run();
      session = await this.env.DB.prepare("SELECT * FROM coding_sessions WHERE task_id=?").bind(taskId).first();
    }
    if (!session || session.owner_id !== ownerId || session.repository !== repository || session.branch !== "main") {
      throw new Error("Coding workspace session does not match the approved owner, repository, or main branch");
    }
    if (["failed", "cancelled"].includes(session.status)) throw new Error("Coding workspace session is terminal and cannot be resumed");
    return session;
  }

  async execute(rawInput, rawContext) {
    const context = requireTaskContext(rawContext);
    const input = validateCodingOperation(rawInput, this.env);
    const repository = input.operation === "checkout"
      ? input.repository
      : String((await this.env.DB.prepare("SELECT repository FROM coding_sessions WHERE task_id=?").bind(context.taskId).first())?.repository || "");
    if (!repository) throw new Error("Start the coding session with a checked-out, allowlisted repository before using workspace operations");
    validateCodingRepository(repository, this.env);
    const session = await this.assertTaskAccess(context, repository, input.operation === "checkout");
    if (input.operation === "checkout" && input.branch !== "main") throw new Error("Coding runtime checkout is restricted to main");
    const container = await this.ensureContainer(repository, context.taskId);
    const metadata = await this.ctx.storage.get(METADATA_KEY);
    if (metadata?.repository && metadata.repository !== repository) {
      throw new Error("A coding workspace cannot be reused for a different repository");
    }
    if (!metadata?.repository) await this.ctx.storage.put(METADATA_KEY, { taskId: context.taskId, repository });

    let result;
    if (input.operation === "checkout") {
      const existing = await this.run(container, [
        "git", "-C", WORKSPACE_ROOT, "rev-parse", "--is-inside-work-tree",
      ], { cwd: "/workspace" }).catch(() => null);
      let clone = { stdout: "existing checkout", stderr: "" };
      if (existing?.stdout.trim() !== "true") {
        clone = await this.runBounded(container, [
          "git", "clone", "--filter=blob:none", "--depth=1", "--single-branch",
          "--branch=main", "https://github.com/" + repository + ".git", "project",
        ], 90, { cwd: "/workspace" });
      } else {
        const [currentBranch, remoteUrl] = await Promise.all([
          this.run(container, ["git", "branch", "--show-current"]),
          this.run(container, ["git", "remote", "get-url", "origin"]),
        ]);
        if (currentBranch.stdout.trim() !== "main"
            || remoteUrl.stdout.trim() !== "https://github.com/" + repository + ".git") {
          throw new Error("Existing checkout does not match the approved repository main branch");
        }
      }
      await this.run(container, ["git", "config", "user.name", "CloudPilot"]);
      await this.run(container, ["git", "config", "user.email", "cloudpilot@users.noreply.github.com"]);
      const head = (await this.run(container, ["git", "rev-parse", "HEAD"])).stdout.trim();
      await this.env.DB.prepare(
        "UPDATE coding_sessions SET base_sha=COALESCE(base_sha,?),status='active',last_error=NULL,updated_at=? WHERE task_id=?"
      ).bind(head, nowIso(), context.taskId).run();
      await this.checkpoint(container, context.taskId);
      result = { repository, branch: "main", base_sha: head, checkout: clone.stdout.trim() || "ready", checkpoint: true };
    } else if (input.operation === "status") {
      const [status, head] = await Promise.all([
        this.run(container, ["git", "status", "--short", "--branch"]),
        this.run(container, ["git", "rev-parse", "HEAD"]),
      ]);
      result = { repository, branch: "main", head_sha: head.stdout.trim(), status: status.stdout.trim() };
    } else if (input.operation === "list_files") {
      const safePath = input.path;
      const script = `import json,pathlib,sys
root=pathlib.Path('/workspace/project').resolve()
rel=sys.argv[1]
current=root
for part in ([] if rel=="." else rel.split("/")):
    current=current/part
    if current.is_symlink():
        raise SystemExit("symbolic links are not inspected")
directory=current.resolve(strict=True)
if not directory.is_relative_to(root) or not directory.is_dir():
    raise SystemExit("directory must remain inside the project workspace")
excluded={"node_modules","vendor","dist","build",".next",".cache","coverage"}
entries=[]
truncated=False
for child in sorted(directory.iterdir(),key=lambda item:item.name.lower()):
    if child.name.startswith(".") or child.name in excluded or child.is_symlink():
        continue
    if not (child.is_dir() or child.is_file()):
        continue
    entries.append({"name":child.name,"type":"directory" if child.is_dir() else "file"})
    if len(entries)>=200:
        truncated=True
        break
print(json.dumps({"path":rel,"entries":entries,"truncated":truncated}))
`;
      const listing = await this.run(container, ["python3", "-c", script, safePath]);
      result = JSON.parse(listing.stdout);
    } else if (input.operation === "read_file") {
      const safePath = validateWorkspacePath(input.path);
      const script = `import pathlib,sys
root=pathlib.Path('/workspace/project').resolve()
current=root
for part in sys.argv[1].split("/"):
    current=current/part
    if current.is_symlink():
        raise SystemExit("symbolic links are not read")
path=current.resolve(strict=True)
if not path.is_relative_to(root) or not path.is_file():
    raise SystemExit("file must remain inside the project workspace")
data=path.read_bytes()
if len(data)>65536:
    raise SystemExit("file exceeds 64 KiB")
sys.stdout.buffer.write(data)
`;
      const file = await this.run(container, ["python3", "-c", script, safePath]);
      result = { path: safePath, content: file.stdout };
    } else if (input.operation === "apply_patch") {
      const encoded = encodeBase64Utf8(input.patch);
      await this.run(container, ["python3", "-c", "import base64,os;open('/workspace/.cloudpilot.patch','wb').write(base64.b64decode(os.environ['CLOUDPILOT_PATCH']))"], {
        cwd: "/workspace", env: { CLOUDPILOT_PATCH: encoded },
      });
      try {
        await this.run(container, ["git", "apply", "--check", "/workspace/.cloudpilot.patch"]);
        await this.run(container, ["git", "apply", "/workspace/.cloudpilot.patch"]);
      } finally {
        await this.run(container, ["rm", "-f", "/workspace/.cloudpilot.patch"], { cwd: "/workspace" }).catch(() => {});
      }
      const checkpoint = await this.checkpoint(container, context.taskId);
      result = { changed_paths: input.paths, applied: true, checkpoint };
    } else if (input.operation === "diff") {
      const pending = await this.run(container, ["git", "log", "--format=%H", "origin/main..HEAD"]);
      const pendingCommits = pending.stdout.split(/\r?\n/).filter(Boolean);
      const workingStatus = await this.run(container, ["git", "status", "--porcelain"]);
      let diff;
      if (pendingCommits.length) {
        if (pendingCommits.length !== 1 || workingStatus.stdout.trim()) {
          throw new Error("An unpublished commit exists alongside additional changes; review and publish it before continuing");
        }
        diff = await this.run(container, [
          "git", "show", "--format=", "--no-ext-diff", "--unified=0", "HEAD",
        ], { maxOutputBytes: 256 * 1024 });
      } else {
        // Intent-to-add makes untracked text files part of the exact diff preview without staging content.
        await this.run(container, ["git", "add", "-N", "-A"]);
        const changedPaths = await this.run(container, ["git", "diff", "--name-only", "HEAD"]);
        const files = changedPaths.stdout.split(/\r?\n/).filter(Boolean);
        if (files.some((path) => SECRET_FILE.test(path) || path.startsWith(".github/workflows/") || path === "infra/cloudflare/wrangler.toml")) {
          throw new Error("Workspace diff includes a protected credential, workflow, or runtime configuration path");
        }
        diff = await this.run(container, [
          "git", "diff", "HEAD", "--no-ext-diff", "--unified=0",
        ], { maxOutputBytes: 256 * 1024 });
      }
      if (diff.stdout.includes("[output truncated]")) {
        throw new Error("Workspace diff exceeds the 256 KiB review limit");
      }
      const changedPaths = pendingCommits.length
        ? (await this.run(container, ["git", "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).stdout.split(/\r?\n/).filter(Boolean)
        : (await this.run(container, ["git", "diff", "--name-only", "HEAD"])).stdout.split(/\r?\n/).filter(Boolean);
      if (changedPaths.some((path) => SECRET_FILE.test(path) || path.startsWith(".github/workflows/") || path === "infra/cloudflare/wrangler.toml")) {
        throw new Error("Workspace diff includes a protected credential, workflow, or runtime configuration path");
      }
      result = {
        diff: diff.stdout,
        diff_sha256: await sha256Hex(diff.stdout),
        byte_length: new TextEncoder().encode(diff.stdout).byteLength,
        changed_paths: changedPaths,
        truncated: false,
      };
    } else if (input.operation === "checkpoint") {
      result = await this.checkpoint(container, context.taskId);
    } else if (input.operation === "commit_push") {
      if (!context.approvalId || !/^[a-f0-9]{64}$/i.test(context.actionHash || "")) {
        throw new Error("Direct push requires the exact consumed owner approval for this commit action");
      }
      const approval = await this.env.DB.prepare(
        "SELECT id,task_id,step_id,owner_id,status,action_hash,consumed_at FROM orchestrator_step_approvals " +
        "WHERE id=? AND task_id=? AND step_id=? AND owner_id=? AND status='consumed' AND action_hash=? AND consumed_at IS NOT NULL"
      ).bind(context.approvalId, context.taskId, context.stepId, context.ownerId, context.actionHash).first();
      if (!approval) throw new Error("Exact owner step approval is not consumed; push was withheld");
      const branch = (await this.run(container, ["git", "branch", "--show-current"])).stdout.trim();
      if (branch !== "main") throw new Error("Direct coding pushes are restricted to the current main branch");
      const pending = await this.run(container, ["git", "log", "--format=%H", "origin/main..HEAD"]);
      const pendingCommits = pending.stdout.split(/\r?\n/).filter(Boolean);
      if (pendingCommits.length > 1) throw new Error("Multiple unpublished commits require manual reconciliation before push");
      let stagedDiff;
      let commitSha;
      let files = [];
      if (pendingCommits.length === 1) {
        const workingStatus = await this.run(container, ["git", "status", "--porcelain"]);
        if (workingStatus.stdout.trim()) {
          throw new Error("An unpublished commit exists alongside additional changes; push or reconcile it before continuing");
        }
        commitSha = pendingCommits[0];
        files = (await this.run(container, [
          "git", "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD",
        ])).stdout.split(/\r?\n/).filter(Boolean);
        stagedDiff = await this.run(container, [
          "git", "show", "--format=", "--no-ext-diff", "--unified=0", "HEAD",
        ], { maxOutputBytes: 256 * 1024 });
      } else {
        await this.run(container, ["git", "add", "-A"]);
        const staged = await this.run(container, ["git", "diff", "--cached", "--name-only"]);
        files = staged.stdout.split(/\r?\n/).filter(Boolean);
        if (files.some((path) => SECRET_FILE.test(path) || path.startsWith(".github/workflows/") || path === "infra/cloudflare/wrangler.toml")) {
          throw new Error("Commit contains a protected credential, workflow, or runtime configuration path");
        }
        const binaryFiles = await this.run(container, ["git", "diff", "--cached", "--numstat"]);
        if (binaryFiles.stdout.split(/\r?\n/).some((line) => /^-\s+-\s+/.test(line))) {
          throw new Error("Binary changes cannot be approved by the text-diff review flow");
        }
        stagedDiff = await this.run(container, [
          "git", "diff", "--cached", "--no-ext-diff", "--unified=0",
        ], { maxOutputBytes: 256 * 1024 });
      }
      if (files.some((path) => SECRET_FILE.test(path) || path.startsWith(".github/workflows/") || path === "infra/cloudflare/wrangler.toml")) {
        throw new Error("Commit contains a protected credential, workflow, or runtime configuration path");
      }
      if (stagedDiff.stdout.includes("[output truncated]")) throw new Error("Staged diff exceeds the 256 KiB commit review limit");
      const actualDiffHash = await sha256Hex(stagedDiff.stdout);
      if (actualDiffHash !== input.expected_diff_sha256) {
        throw new Error("Workspace diff changed after owner review; commit and push were withheld");
      }
      if (credentialLikeDiff(stagedDiff.stdout)) throw new Error("Staged diff appears to contain credentials; commit and push were withheld");
      if (!commitSha) {
        if (!files.length) throw new Error("There are no staged changes awaiting commit");
        const binaryFiles = await this.run(container, ["git", "diff", "--cached", "--numstat"]);
        if (binaryFiles.stdout.split(/\r?\n/).some((line) => /^-\s+-\s+/.test(line))) {
          throw new Error("Binary changes cannot be approved by the text-diff review flow");
        }
        await this.run(container, ["git", "commit", "-m", input.message]);
        commitSha = (await this.run(container, ["git", "rev-parse", "HEAD"])).stdout.trim();
      }
      if (!/^[a-f0-9]{40}$/i.test(commitSha)) throw new Error("Git did not return a valid commit SHA");
      const permitUntil = new Date(Date.now() + 90_000).toISOString();
      const permit = await this.env.DB.prepare(
        "UPDATE coding_sessions SET push_authorized_until=?,push_approval_id=?,push_action_hash=?,push_step_id=?,push_commit_sha=?,updated_at=? " +
        "WHERE task_id=? AND owner_id=? AND repository=? AND status='active'"
      ).bind(permitUntil, context.approvalId, context.actionHash, context.stepId, commitSha, nowIso(), context.taskId, context.ownerId, repository).run();
      if (Number(permit?.meta?.changes || 0) !== 1) throw new Error("Could not bind the single-use GitHub push permit to the coding session");
      try {
        let pushError = null;
        try {
          await this.runBounded(container, ["git", "push", "origin", "HEAD:refs/heads/main"], 60);
        } catch (error) {
          // A lost Git response is ambiguous; resolve the exact remote ref before deciding.
          pushError = error;
        }
        const remote = (await this.runBounded(container, ["git", "ls-remote", "origin", "refs/heads/main"], 45)).stdout.trim().split(/\s+/)[0];
        if (remote !== commitSha) {
          if (pushError) throw pushError;
          throw new Error("GitHub main did not resolve to the exact commit just pushed; completion was not accepted");
        }
        await this.env.DB.prepare(
          "UPDATE coding_sessions SET last_commit_sha=?,status='active',push_authorized_until=NULL,push_approval_id=NULL,push_action_hash=NULL,push_step_id=NULL,push_commit_sha=NULL,last_error=NULL,updated_at=? WHERE task_id=?"
        ).bind(commitSha, nowIso(), context.taskId).run();
        await this.checkpoint(container, context.taskId);
        result = {
          repository, branch: "main", commit_sha: commitSha, pushed: true,
          verification: { status: "verified", method: "github_main_read_after_push", branch: "main", commit_sha: commitSha },
        };
      } finally {
        await this.env.DB.prepare(
          "UPDATE coding_sessions SET push_authorized_until=NULL,push_approval_id=NULL,push_action_hash=NULL,push_step_id=NULL,push_commit_sha=NULL,updated_at=? WHERE task_id=?"
        ).bind(nowIso(), context.taskId).run();
      }
    }
    return { operation: input.operation, ...result };
  }
}
