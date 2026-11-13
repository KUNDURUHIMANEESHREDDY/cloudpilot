import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNvidiaProviderRegisteredForDevelopment,
  getNvidiaProviderRegistryStatus
} from "../src/provider-registry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

function migratedDatabase() {
  const db = new DatabaseSync(":memory:");
  const migrations = readdirSync(migrationsDir)
    .filter(name => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  for (const migration of migrations) {
    db.exec(readFileSync(resolve(migrationsDir, migration), "utf8"));
  }
  return db;
}

function adapterDb(db) {
  return {
    prepare(sql) {
      const statement = {
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { return db.prepare(sql).get(...this.values) ?? null; }
      };
      return statement;
    }
  };
}

test("D1 migration registers only Step 5 as disabled, development-only metadata", () => {
  const db = migratedDatabase();
  try {
    const row = db.prepare("SELECT * FROM nvidia_provider_registry").get();
    assert.equal(row.provider, "nvidia-nim");
    assert.equal(row.endpoint, "https://integrate.api.nvidia.com");
    assert.equal(row.model_id, "stepfun-ai/step-5-preview");
    assert.equal(row.credential_binding, "NVIDIA_NIM_API_KEY");
    assert.equal(row.allowed_environment, "development");
    assert.equal(row.enabled, 0);
    assert.equal(row.production_eligible, 0);
    assert.equal(row.entitlement_status, "unverified");
    assert.equal(row.max_cost_microunits, 0);
    assert.equal("api_key" in row, false);
    assert.equal("encrypted_api_key" in row, false);
  } finally {
    db.close();
  }
});

test("registry diagnostics distinguish a missing registry from an unverified provider", async () => {
  const missing = await getNvidiaProviderRegistryStatus({
    prepare() {
      const statement = { bind() { return statement; }, async first() { return null; } };
      return statement;
    }
  });
  assert.equal(missing.registered, false);
  assert.equal(missing.reason, "provider_registry_entry_missing");

  const db = migratedDatabase();
  try {
    const status = await getNvidiaProviderRegistryStatus(adapterDb(db));
    assert.equal(status.registered, true);
    assert.equal(status.enabled, false);
    assert.equal(status.eligible_for_development, false);
    assert.equal(status.production_eligible, false);
    assert.equal(status.reason, "developer_preview_unverified");
  } finally {
    db.close();
  }
});

test("development registry becomes eligible only after explicit local verification and enablement", async () => {
  const db = migratedDatabase();
  try {
    db.prepare("UPDATE nvidia_provider_registry SET enabled=1,entitlement_status='developer_preview_verified' WHERE id=?")
      .run("nvidia-nim-step-5-preview");
    const status = await getNvidiaProviderRegistryStatus(adapterDb(db));
    assert.equal(status.status, "enabled");
    assert.equal(status.eligible_for_development, true);
    assert.equal(status.production_eligible, false);
    assert.equal(status.max_cost_microunits, 0);
    assert.equal((await assertNvidiaProviderRegisteredForDevelopment(adapterDb(db))).model_id, "stepfun-ai/step-5-preview");
  } finally {
    db.close();
  }
});

test("registry constraints reject alternate models, production eligibility, paid ceilings and production scope", () => {
  const db = migratedDatabase();
  try {
    assert.throws(() => db.prepare("UPDATE nvidia_provider_registry SET production_eligible=1").run(), /CHECK constraint failed/);
    assert.throws(() => db.prepare("UPDATE nvidia_provider_registry SET max_cost_microunits=1").run(), /CHECK constraint failed/);
    assert.throws(() => db.prepare("UPDATE nvidia_provider_registry SET allowed_environment='production'").run(), /CHECK constraint failed/);
    assert.throws(() => db.prepare("UPDATE nvidia_provider_registry SET model_id='other/model'").run(), /CHECK constraint failed/);
  } finally {
    db.close();
  }
});
