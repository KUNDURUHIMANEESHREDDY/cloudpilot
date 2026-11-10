import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(resolve(here, "../migrations/0013_memory_lifecycle.sql"), "utf8");
const source = readFileSync(resolve(here, "../src/memory-lifecycle.mjs"), "utf8");

test("memory lifecycle migration is additive and preserves archived generations", () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS memory_usage_monthly/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS memory_compaction_state/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS memory_archives/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS memory_sync_outbox/);
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM|ALTER TABLE .*DROP/i);
});

test("Mem0 calls use scoped Token authentication and bounded retrieval", () => {
  assert.match(source, /Authorization|authorization.*Token/);
  assert.match(source, /filters: \{ user_id: scopeId\(ownerId\), agent_id: agentId\(state.active_generation\) \}/);
  assert.match(source, /top_k: 8/);
  assert.match(source, /MEM0_API_KEY/);
});

test("compaction archives before replacing the active summary and never deletes history", () => {
  assert.ok(source.indexOf("INSERT INTO memory_archives") < source.indexOf("INSERT INTO agent_memory"));
  assert.match(source, /cloudpilot\.compacted_summary/);
  assert.match(source, /active_generation/);
  assert.doesNotMatch(source, /deleteAll|DELETE FROM memory_archives|DELETE FROM task_events|DELETE FROM orchestrator_events/);
});

test("Mem0 quota thresholds pause cloud calls and retain D1 fallback", () => {
  assert.match(source, /DEFAULT_THRESHOLD_PERCENT = 70/);
  assert.match(source, /mem0_paused_month/);
  assert.match(source, /monthly_threshold_reached/);
  assert.match(source, /status='dead_letter'/);
});
