import type { Pool } from "pg";

/**
 * Migrations are kept as strings so the compiled service needs no extra files.
 * Never edit a migration that has shipped; add a new one.
 */
const MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "001_init",
    sql: `
      CREATE TABLE tickets (
        key                 text PRIMARY KEY,
        state               text NOT NULL CHECK (state IN ('WORKING', 'WAITING', 'PR_OPEN', 'FAILED', 'CANCELLED')),
        -- false from a state change until the Jira label has been written
        label_synced        boolean NOT NULL DEFAULT false,
        branch              text NOT NULL,
        worktree_path       text,
        session_id          text,
        -- last cumulative cost the SDK reported for session_id (results are cumulative on resume)
        session_cost_usd    numeric(12, 6) NOT NULL DEFAULT 0,
        question_comment_id text,
        question_at         timestamptz,
        pr_url              text,
        pr_comment_at       timestamptz,
        -- spend since the ticket was last claimed
        cost_usd            numeric(12, 6) NOT NULL DEFAULT 0,
        fix_rounds_used     integer NOT NULL DEFAULT 0,
        failure_reason      text,
        claimed_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX tickets_state_idx ON tickets (state);

      CREATE TABLE runs (
        id          bigserial PRIMARY KEY,
        ticket_key  text NOT NULL REFERENCES tickets (key),
        started_at  timestamptz NOT NULL DEFAULT now(),
        ended_at    timestamptz,
        outcome     text,
        cost_usd    numeric(12, 6) NOT NULL DEFAULT 0,
        transcript  jsonb
      );
      CREATE INDEX runs_ticket_idx ON runs (ticket_key, started_at);
      CREATE INDEX runs_started_idx ON runs (started_at);

      CREATE TABLE service_comments (
        ticket_key  text NOT NULL,
        comment_id  text NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (ticket_key, comment_id)
      );
    `,
  },
  {
    id: "002_ticket_summary",
    sql: `
      -- the ticket's title in Jira as of the last claim; NULL for tickets claimed before this column existed
      ALTER TABLE tickets ADD COLUMN summary text;
    `,
  },
];

/** Arbitrary constant identifying this service's migration lock. */
const MIGRATION_LOCK = 7_402_001;

/** Applies every migration that has not been applied yet. Safe to call on every start and from several instances. */
export async function migrate(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ id: string }>("SELECT id FROM schema_migrations")).rows.map((row) => row.id));
    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      await client.query(migration.sql);
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
      applied.push(migration.id);
    }
    await client.query("COMMIT");
    return applied;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
