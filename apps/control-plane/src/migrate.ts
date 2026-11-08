import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required to run migrations");
const migrationPath = resolve(process.cwd(), "infra/migrations/0001_core.sql");
const sql = await readFile(migrationPath, "utf8");
const pool = new Pool({ connectionString, max: 1, application_name: "cloudpilot-migrator" });
try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
    process.stdout.write(JSON.stringify({ event: "migration_applied", migration: "0001_core" }) + "\n");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
} finally { await pool.end(); }
