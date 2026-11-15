import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const dump = resolve(process.argv[2] ?? "backup-verification.sql");
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const root = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "cloudpilot-d1-restore-"));
const state = join(root, "state");
const config = join(root, "wrangler.toml");
const importFile = join(root, "restore-import.sql");

function wrangler(args) {
  const argv = ["exec", "wrangler", "d1", "execute", "cloudpilot-d1-restore-drill", ...args, "--config", config, "--persist-to", state];
  const command = process.platform === "win32" ? "powershell.exe" : "pnpm";
  const commandArgs = process.platform === "win32"
    ? ["-NoProfile", "-NonInteractive", "-Command", "& pnpm " + argv.map((arg) => "'" + arg.replaceAll("'", "''") + "'").join(" ") + "; exit $LASTEXITCODE"]
    : argv;
  const result = spawnSync(command, commandArgs, { cwd: workspace, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    throw new Error("Local D1 restore command failed (" + result.status + "): " + (result.error?.message || result.stderr || result.stdout));
  }
  return result.stdout;
}

function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i += 1; } continue; }
    if (quote) {
      if (quote === "]" && ch === "]") quote = null;
      else if (quote !== "]" && ch === quote) {
        if (next === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "-" && next === "-") { lineComment = true; i += 1; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "[") { quote = "]"; continue; }
    if (ch === ";") {
      const statement = sql.slice(start, i + 1).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

try {
  const sql = await readFile(dump, "utf8");
  const createTables = [];
  const other = [];
  const indexes = [];
  const dataByTable = new Map();
  const dependencies = new Map();
  for (const statement of splitSqlStatements(sql)) {
    const normalized = statement.replace(/^\uFEFF/, "").trim();
    if (/^(PRAGMA\b|BEGIN\b|COMMIT\b)/i.test(normalized)) continue;
    if (/^CREATE\s+TABLE\b/i.test(normalized)) {
      createTables.push(normalized);
      const table = normalized.match(/^CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["']?([A-Za-z_][A-Za-z0-9_]*)/i)?.[1];
      if (table) {
        const refs = [...normalized.matchAll(/\bREFERENCES\s+["']?([A-Za-z_][A-Za-z0-9_]*)/gi)].map((match) => match[1]);
        dependencies.set(table, refs);
      }
    } else if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(normalized)) {
      indexes.push(normalized);
    } else {
      const data = normalized.match(/^(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE)\s+["']?([A-Za-z_][A-Za-z0-9_]*)/i);
      if (data) {
        const table = data[1];
        if (!dataByTable.has(table)) dataByTable.set(table, []);
        dataByTable.get(table).push(normalized);
      } else {
        other.push(normalized);
      }
    }
  }

  // D1 exports interleave each table's rows immediately after its CREATE TABLE.
  // Restore all DDL first, then load rows in parent-before-child foreign-key order.
  const tableNames = createTables.map((statement) => statement.match(/^CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["']?([A-Za-z_][A-Za-z0-9_]*)/i)?.[1]).filter(Boolean);
  const visited = new Set();
  const visiting = new Set();
  const orderedTables = [];
  function visit(table) {
    if (visited.has(table) || visiting.has(table)) return;
    visiting.add(table);
    for (const parent of dependencies.get(table) ?? []) if (tableNames.includes(parent)) visit(parent);
    visiting.delete(table);
    visited.add(table);
    orderedTables.push(table);
  }
  for (const table of tableNames) visit(table);
  const orderedData = orderedTables.flatMap((table) => dataByTable.get(table) ?? []);
  orderedData.push(...(dataByTable.get("sqlite_sequence") ?? []));
  for (const [table, statements] of dataByTable) {
    if (!tableNames.includes(table) && table !== "sqlite_sequence") orderedData.push(...statements);
  }
  await writeFile(importFile, [...createTables, ...other, ...orderedData, ...indexes].join("\n") + "\n", { mode: 0o600 });

  const main = join(workspace, "infra/cloudflare/src/index.mjs").split(String.fromCharCode(92)).join("/");
  await writeFile(config, [
    'name = "cloudpilot-d1-restore-drill"',
    'main = "' + main + '"',
    'compatibility_date = "2026-11-09"',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "cloudpilot-d1-restore-drill"',
    'database_id = "00000000-0000-4000-8000-000000000001"',
    "",
  ].join(String.fromCharCode(10)), { mode: 0o600 });

  wrangler(["--local", "--file", importFile]);
  const requiredTables = [
    "inbound_events", "runtime_heartbeats", "telegram_reply_outbox", "tasks",
    "task_events", "task_runs", "task_run_events", "execution_plans",
    "inference_usage_events", "agent_memory", "task_memory", "orchestrator_jobs",
    "orchestrator_events", "task_approvals", "orchestrator_step_runs",
    "orchestrator_step_approvals", "memory_usage_monthly", "memory_compaction_state",
    "memory_archives", "memory_sync_outbox",
  ];
  const query = requiredTables.map((table) => "SELECT COUNT(*) AS row_count FROM " + table).join(";");
  const results = JSON.parse(wrangler(["--local", "--command", query, "--json"]));
  if (!Array.isArray(results) || results.length !== requiredTables.length ||
      results.some((item) => item.success !== true || item.results?.length !== 1 ||
        !Number.isInteger(item.results[0].row_count) || item.results[0].row_count < 0)) {
    throw new Error("Restored D1 did not pass all 20 application-table read checks.");
  }
  console.log("ISOLATED_D1_RESTORE_DRILL_PASSED: all 20 application tables are readable in a disposable local D1 database.");
} finally {
  await rm(root, { recursive: true, force: true });
}
