import test from "node:test";
import assert from "node:assert/strict";
import {
  parseGitHubRepositoryUrl,
  extractGitHubRepositoryUrl,
  isGitHubRepositoryReportRequest,
  fetchGitHubRepositoryReport
} from "../src/github-repo-report.mjs";

test("accepts only canonical HTTPS GitHub repository URLs", () => {
  assert.deepEqual(parseGitHubRepositoryUrl("https://github.com/acme/widget.git"), {
    owner: "acme", repository: "widget", fullName: "acme/widget", url: "https://github.com/acme/widget"
  });
  assert.throws(() => parseGitHubRepositoryUrl("https://evil.example/acme/widget"), /HTTPS GitHub/);
  assert.throws(() => parseGitHubRepositoryUrl("https://github.com/acme/widget/tree/main"), /repository URL itself/);
  assert.throws(() => parseGitHubRepositoryUrl("https://user:pass@github.com/acme/widget"), /HTTPS GitHub/);
  assert.throws(() => parseGitHubRepositoryUrl("http://github.com/acme/widget"), /HTTPS GitHub/);
});

test("detects explicit repository-report requests and extracts URLs", () => {
  const message = "https://github.com/acme/widget get the report of this repo";
  assert.equal(extractGitHubRepositoryUrl(message), "https://github.com/acme/widget");
  assert.equal(isGitHubRepositoryReportRequest(message), true);
  assert.equal(isGitHubRepositoryReportRequest("https://github.com/acme/widget"), false);
  assert.equal(isGitHubRepositoryReportRequest("/repo https://github.com/acme/widget"), true);
});

test("fetches bounded public repository evidence from fixed GitHub API hosts", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  const base64 = value => btoa(unescape(encodeURIComponent(value)));
  globalThis.fetch = async url => {
    const value = String(url);
    requested.push(value);
    if (value.endsWith("/repos/acme/widget")) return new Response(JSON.stringify({
      private: false, default_branch: "main", description: "Example", language: "TypeScript",
      stargazers_count: 7, forks_count: 2, open_issues_count: 1, updated_at: "2026-11-12T00:00:00Z",
      license: { spdx_id: "MIT" }, topics: ["agents"]
    }), { status: 200 });
    if (value.includes("/contents?ref=main")) return new Response(JSON.stringify([
      { name: "README.md", type: "file" }, { name: "package.json", type: "file" },
      { name: "src", type: "dir" }
    ]), { status: 200 });
    if (value.includes("/commits?per_page=5")) return new Response(JSON.stringify([{
      sha: "abcdef1234567890", html_url: "https://github.com/acme/widget/commit/abcdef",
      commit: { message: "Add feature\nDetails", author: { date: "2026-11-12T00:00:00Z" } }
    }]), { status: 200 });
    if (value.includes("/contents/README.md?ref=main")) return new Response(JSON.stringify({
      type: "file", encoding: "base64", size: 15, content: base64("# Example\nHello")
    }), { status: 200 });
    if (value.includes("/contents/package.json?ref=main")) return new Response(JSON.stringify({
      type: "file", encoding: "base64", size: 18, content: base64('{"name":"widget"}')
    }), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  try {
    const report = await fetchGitHubRepositoryReport("https://github.com/acme/widget");
    assert.equal(report.repository.full_name, "acme/widget");
    assert.equal(report.repository.default_branch, "main");
    assert.match(report.readme_excerpt, /Hello/);
    assert.equal(report.manifests[0].name, "package.json");
    assert.equal(report.recent_commits[0].message, "Add feature");
    assert.ok(requested.every(url => url.startsWith("https://api.github.com/")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("redacts credential-shaped strings from repository text before returning evidence", async () => {
  const originalFetch = globalThis.fetch;
  const base64 = value => btoa(unescape(encodeURIComponent(value)));
  globalThis.fetch = async url => {
    const value = String(url);
    if (value.endsWith("/repos/acme/widget")) return new Response(JSON.stringify({ private: false, default_branch: "main" }), { status: 200 });
    if (value.includes("/contents?ref=main")) return new Response(JSON.stringify([{ name: "README.md", type: "file" }]), { status: 200 });
    if (value.includes("/commits?per_page=5")) return new Response("[]", { status: 200 });
    if (value.includes("/contents/README.md?ref=main")) return new Response(JSON.stringify({
      type: "file", encoding: "base64", size: 40, content: base64("token ghp_abcdefghijklmnopqrstuvwxyz")
    }), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  try {
    const report = await fetchGitHubRepositoryReport("https://github.com/acme/widget");
    assert.doesNotMatch(report.readme_excerpt, /ghp_abcdefghijklmnopqrstuvwxyz/);
    assert.match(report.readme_excerpt, /REDACTED GITHUB TOKEN/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refuses private repositories and does not attempt to read their contents", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async url => {
    requested.push(String(url));
    return new Response(JSON.stringify({ private: true, default_branch: "main" }), { status: 200 });
  };
  try {
    await assert.rejects(fetchGitHubRepositoryReport("https://github.com/acme/private"), /public GitHub repositories only/);
    assert.equal(requested.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
