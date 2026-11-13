const API = "https://api.github.com";
const MAX_README_CHARS = 2800;
const MAX_MANIFEST_CHARS = 1000;
const MAX_ROOT_ENTRIES = 50;
const MANIFEST_NAMES = [
  "package.json", "pnpm-workspace.yaml", "requirements.txt", "pyproject.toml",
  "Cargo.toml", "go.mod", "composer.json", "wrangler.toml", "Dockerfile", "Makefile"
];

function cleanText(value, max) {
  return String(value || "").replace(/\u0000/g, "").slice(0, max);
}

function redactSecrets(value) {
  return String(value || "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED GITHUB TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED API KEY]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED AWS KEY]")
    .replace(/\b[0-9]{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED BOT TOKEN]");
}

function decodeBase64Utf8(value) {
  const binary = atob(String(value || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function parseGitHubRepositoryUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length > 500) {
    throw new Error("Provide a GitHub repository URL in the form https://github.com/owner/repository.");
  }
  let url;
  try { url = new URL(rawUrl.trim().replace(/[),.;!?]+$/, "")); }
  catch { throw new Error("That is not a valid GitHub repository URL."); }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port
      || url.username || url.password || url.search || url.hash) {
    throw new Error("Repository reports only accept HTTPS GitHub repository URLs; arbitrary external URLs are blocked.");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error("Use the repository URL itself, not a file, folder, issue, or branch URL.");
  }
  const owner = parts[0];
  const repository = parts[1].replace(/\.git$/i, "");
  const valid = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
  if (!valid.test(owner) || !valid.test(repository) || owner === "." || owner === ".."
      || repository === "." || repository === "..") {
    throw new Error("The GitHub owner or repository name is invalid.");
  }
  return { owner, repository, fullName: owner + "/" + repository, url: "https://github.com/" + owner + "/" + repository };
}

export function extractGitHubRepositoryUrl(text) {
  if (typeof text !== "string") return null;
  const command = text.match(/^\/repo(?:@\w+)?\s+(\S+)/i);
  if (command) return command[1];
  const match = text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?/i);
  return match ? match[0] : null;
}

export function isGitHubRepositoryReportRequest(text) {
  if (typeof text !== "string") return false;
  if (/^\/repo(?:@\w+)?(?:\s|$)/i.test(text.trim())) return true;
  return Boolean(extractGitHubRepositoryUrl(text)
    && /\b(report|summary|review|audit|analy[sz]e|inspect|examine)\b/i.test(text));
}

async function githubJson(path) {
  const response = await fetch(API + path, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "CloudPilot-ReadOnly-Repository-Reporter/1.0"
    },
    redirect: "error",
    signal: AbortSignal.timeout(12000)
  });
  if (response.status === 404) {
    throw new Error("Repository is private or not found. CloudPilot's repository reporter currently supports public GitHub repositories only.");
  }
  if (response.status === 403 || response.status === 429) {
    throw new Error("GitHub's public API rate limit or access policy blocked this report. Try again later.");
  }
  if (!response.ok) throw new Error("GitHub repository lookup failed with HTTP " + response.status + ".");
  return response.json();
}

async function fetchTextFile(owner, repository, path, branch, maxChars) {
  try {
    const data = await githubJson("/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository)
      + "/contents/" + path.split("/").map(encodeURIComponent).join("/")
      + "?ref=" + encodeURIComponent(branch));
    if (data.type !== "file" || data.encoding !== "base64" || typeof data.content !== "string"
        || Number(data.size || 0) > 65536) return null;
    return redactSecrets(decodeBase64Utf8(data.content)).slice(0, maxChars);
  } catch (error) {
    if (String(error?.message || "").includes("Repository is private or not found")) return null;
    throw error;
  }
}

export async function fetchGitHubRepositoryReport(rawUrl) {
  const repo = parseGitHubRepositoryUrl(rawUrl);
  const base = "/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.repository);
  const metadata = await githubJson(base);
  if (metadata.private !== false) {
    throw new Error("This repository is not public. Private-repository access is not enabled for CloudPilot's read-only reporter.");
  }
  const branch = cleanText(metadata.default_branch, 120);
  if (!branch) throw new Error("GitHub did not return a default branch for this repository.");

  const [root, commits, readme] = await Promise.all([
    githubJson(base + "/contents?ref=" + encodeURIComponent(branch)),
    githubJson(base + "/commits?per_page=5"),
    fetchTextFile(repo.owner, repo.repository, "README.md", branch, MAX_README_CHARS)
      .catch(error => {
        if (String(error?.message || "").includes("HTTP 404")) return null;
        throw error;
      })
  ]);

  const entries = Array.isArray(root) ? root : [];
  const rootFiles = entries.slice(0, MAX_ROOT_ENTRIES).map(item => ({
    name: cleanText(item.name, 120),
    type: item.type === "dir" ? "directory" : "file"
  }));
  const available = new Set(entries.filter(item => item.type === "file").map(item => item.name));
  const manifestNames = MANIFEST_NAMES.filter(name => available.has(name)).slice(0, 3);
  const manifests = await Promise.all(manifestNames.map(async name => ({
    name,
    excerpt: await fetchTextFile(repo.owner, repo.repository, name, branch, MAX_MANIFEST_CHARS)
  })));

  const recentCommits = (Array.isArray(commits) ? commits : []).slice(0, 5).map(item => ({
    sha: cleanText(item.sha, 12),
    message: cleanText(item.commit?.message?.split("\n")[0], 180),
    date: cleanText(item.commit?.author?.date || item.commit?.committer?.date, 40),
    url: cleanText(item.html_url, 300)
  }));

  return {
    repository: {
      full_name: repo.fullName,
      url: repo.url,
      description: cleanText(metadata.description, 500),
      visibility: "public",
      default_branch: branch,
      language: cleanText(metadata.language, 80),
      license: cleanText(metadata.license?.spdx_id, 80),
      stars: Number(metadata.stargazers_count || 0),
      forks: Number(metadata.forks_count || 0),
      open_issues: Number(metadata.open_issues_count || 0),
      archived: Boolean(metadata.archived),
      updated_at: cleanText(metadata.updated_at, 40),
      topics: Array.isArray(metadata.topics) ? metadata.topics.slice(0, 12).map(x => cleanText(x, 60)) : []
    },
    root_files: rootFiles,
    root_listing_truncated: entries.length > MAX_ROOT_ENTRIES,
    readme_excerpt: readme,
    manifests: manifests.filter(item => item.excerpt),
    recent_commits: recentCommits,
    evidence_urls: {
      repository: repo.url,
      readme: repo.url + "/blob/" + encodeURIComponent(branch) + "/README.md",
      commits: repo.url + "/commits/" + encodeURIComponent(branch)
    },
    limitations: [
      "Read-only public GitHub API inspection; no repository contents were changed.",
      "The report uses repository metadata, the root directory, README, up to three root manifests, and up to five recent commits.",
      "It does not claim a complete source-code, dependency-vulnerability, test-coverage, or runtime audit."
    ]
  };
}
