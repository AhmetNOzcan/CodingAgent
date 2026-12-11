import { randomBytes } from "node:crypto";
import pg from "pg";
import { migrate } from "../../src/db/migrations.js";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://agent:agent@127.0.0.1:5433/jira_coding_agent";

/**
 * A pool bound to a fresh, migrated schema, so database tests never see each
 * other's rows or the development data. Call `drop()` when done.
 */
export async function testDatabase(): Promise<{ pool: pg.Pool; schema: string; drop: () => Promise<void> }> {
  const schema = `test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 12, options: `-c search_path=${schema}` });
  await migrate(pool);
  return {
    pool,
    schema,
    drop: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
