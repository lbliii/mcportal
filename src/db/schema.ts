/**
 * The Postgres pool and the schema: tables are created (and the schema version raised)
 * on start, never dropped. Loads `pg` lazily so local file-backed runs don't need it.
 */
import { processLogger } from '../lib/log.ts';

/** The subset of pg.Pool we use; lets tests pass a pool pinned to a schema. */
export interface Queryable {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
  end?(): Promise<void>;
  /** A dedicated connection, for a transaction (pg.Pool has it). */
  connect?(): Promise<Queryable & { release(): void }>;
}

/** Run `work` in a transaction on its own connection (or straight on `db` if it can't give one). */
export async function transaction<T>(db: Queryable, work: (tx: Queryable) => Promise<T>): Promise<T> {
  if (!db.connect) return work(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function connect(url: string, options: { searchPath?: string } = {}): Promise<Queryable> {
  let pg: typeof import('pg');
  try {
    pg = (await import('pg')).default as unknown as typeof import('pg');
  } catch {
    throw new Error('DATABASE_URL is set but the "pg" package is not installed. Run `npm install` (the Docker image does this).');
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(options.searchPath ? { options: `-c search_path=${options.searchPath}` } : {}),
  });
  pool.on('error', (error) => processLogger().error('postgres.pool_error', { error: error.message }));
  return pool as unknown as Queryable;
}

export const SCHEMA_VERSION = '12';

/** Create or migrate the schema. Replicas starting together take turns; the whole migration is one transaction. */
export async function ensureSchema(db: Queryable): Promise<void> {
  await transaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('mcportal:schema-migration'), hashtext(COALESCE(current_schema(), '')))");
    await migrateSchema(tx);
  });
}

async function migrateSchema(db: Queryable): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_meta (key text PRIMARY KEY, value text NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_profiles (
    user_id text PRIMARY KEY,
    data jsonb NOT NULL,
    rev bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_kv (
    key text PRIMARY KEY,
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_reading (user_id text NOT NULL, url text NOT NULL, data jsonb NOT NULL, PRIMARY KEY(user_id, url))`);
  // v11: private watch subscriptions, bounded snapshots and findings, locked per account.
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_watches (user_id text PRIMARY KEY, data jsonb NOT NULL)`);
  // v2: clips. Content in `data`; `summary` is everything but the content, for lists.
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_clips (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    data jsonb NOT NULL,
    summary jsonb NOT NULL,
    tags text[] NOT NULL DEFAULT '{}',
    search_text text NOT NULL DEFAULT '',
    bytes integer NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_clips_user_created ON mcportal_clips (user_id, created_at DESC)`);
  // v9: full-text clips. Generated vectors backfill existing rows and stay current
  // on insert/update; local/file stores continue to use literal substring search.
  await db.query(`ALTER TABLE mcportal_clips ADD COLUMN IF NOT EXISTS search_vector tsvector
    GENERATED ALWAYS AS (
      setweight(to_tsvector('english'::regconfig, title), 'A') ||
      setweight(to_tsvector('english'::regconfig, search_text), 'D')
    ) STORED`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_clips_search ON mcportal_clips USING GIN (search_vector)`);

  // v3: sharing. A share's content is a copy in `data`; relations are (a, b) pairs.
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_shares (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    hidden_at timestamptz
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_shares_account_created ON mcportal_shares (account_id, created_at DESC)`);
  for (const relation of ['follows', 'mutes', 'blocks', 'intros', 'joins']) {
    await db.query(`CREATE TABLE IF NOT EXISTS mcportal_${relation} (a text NOT NULL, b text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (a, b))`);
    await db.query(`CREATE INDEX IF NOT EXISTS mcportal_${relation}_b ON mcportal_${relation} (b)`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_reports (
    id text PRIMARY KEY,
    reporter_id text NOT NULL,
    status text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_reports_status_created ON mcportal_reports (status, created_at DESC)`);
  // v5: handoffs, pages sent from the room to a new chat (src/handoffs.ts).
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_handoffs (
    user_id text NOT NULL,
    code text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, code)
  )`);
  // v6: what each account has seen in each portal (src/seen.ts).
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_seen (
    user_id text NOT NULL,
    portal_id text NOT NULL,
    ids text[] NOT NULL,
    at timestamptz NOT NULL,
    PRIMARY KEY (user_id, portal_id)
  )`);
  // v7: each account's latest edition, the agent's highlights the room leads with (src/editions.ts).
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_editions (
    user_id text PRIMARY KEY,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
  )`);
  // v8: reblogs (docs/explanation/social.md). A reblog's original, for counting and finding them;
  // at most one reblog per account per original.
  await db.query(`ALTER TABLE mcportal_shares ADD COLUMN IF NOT EXISTS root_id text`);
  await db.query(`UPDATE mcportal_shares SET root_id = data->'reblogOf'->>'root' WHERE root_id IS NULL AND data ? 'reblogOf'`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_shares_root_created ON mcportal_shares (root_id, created_at DESC) WHERE root_id IS NOT NULL`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS mcportal_shares_one_reblog ON mcportal_shares (account_id, root_id) WHERE root_id IS NOT NULL`);
  // v12: multi-instance runtime state (pending OAuth sign-ins/codes, shared usage budgets, rate limiters, worker leases).
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_oauth_pending (
    kind text NOT NULL,
    id text NOT NULL,
    data jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (kind, id)
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_oauth_pending_expires ON mcportal_oauth_pending (expires_at)`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_budget_windows (
    scope text NOT NULL,
    bucket_key text NOT NULL,
    used integer NOT NULL,
    reset_at timestamptz NOT NULL,
    PRIMARY KEY (scope, bucket_key)
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_budget_windows_expires ON mcportal_budget_windows (reset_at)`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_rate_limits (
    bucket text NOT NULL,
    key text NOT NULL,
    count integer NOT NULL,
    reset_at timestamptz NOT NULL,
    PRIMARY KEY (bucket, key)
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS mcportal_rate_limits_expires ON mcportal_rate_limits (reset_at)`);
  await db.query(`CREATE TABLE IF NOT EXISTS mcportal_leases (
    name text PRIMARY KEY,
    owner text NOT NULL,
    expires_at timestamptz NOT NULL
  )`);
  // Each acquisition gets its own token, so a stale holder cannot renew, release or write under a newer lease.
  await db.query(`ALTER TABLE mcportal_leases ADD COLUMN IF NOT EXISTS token text NOT NULL DEFAULT ''`);
  // Charge all usage windows in one statement; any refused window rolls back the others.
  await db.query(`CREATE OR REPLACE FUNCTION mcportal_charge_budget(
    p_user text, p_cost integer, p_now timestamptz,
    p_minute double precision, p_day double precision, p_global double precision
  ) RETURNS TABLE (denied_scope text, denied_until timestamptz)
  LANGUAGE plpgsql AS $fn$
  #variable_conflict use_column
  DECLARE
    v_ok boolean;
    v_i integer;
    v_scope text;
    v_key text;
    v_limit double precision;
    v_reset timestamptz;
  BEGIN
    BEGIN
      -- Same order for every caller: the user's own rows first, the shared global row last.
      FOR v_i IN 1..3 LOOP
        IF v_i = 1 THEN
          v_scope := 'day'; v_key := p_user; v_limit := p_day; v_reset := p_now + 86400 * interval '1 second';
        ELSIF v_i = 2 THEN
          v_scope := 'minute'; v_key := p_user; v_limit := p_minute; v_reset := p_now + 60 * interval '1 second';
        ELSE
          v_scope := 'global'; v_key := '*'; v_limit := p_global; v_reset := p_now + 86400 * interval '1 second';
        END IF;
        v_ok := false;
        INSERT INTO mcportal_budget_windows AS b (scope, bucket_key, used, reset_at)
          SELECT v_scope, v_key, p_cost, v_reset WHERE p_cost <= v_limit
        ON CONFLICT (scope, bucket_key) DO UPDATE SET
          used = CASE WHEN b.reset_at <= p_now THEN p_cost ELSE b.used + p_cost END,
          reset_at = CASE WHEN b.reset_at <= p_now THEN EXCLUDED.reset_at ELSE b.reset_at END
          WHERE (CASE WHEN b.reset_at <= p_now THEN 0 ELSE b.used END)::double precision + p_cost <= v_limit
        RETURNING true INTO v_ok;
        IF NOT COALESCE(v_ok, false) THEN
          RAISE EXCEPTION USING ERRCODE = 'MC001', MESSAGE = 'usage budget exceeded';
        END IF;
      END LOOP;
    EXCEPTION WHEN SQLSTATE 'MC001' THEN
      RETURN QUERY
        SELECT w.scope, COALESCE(b.reset_at, p_now + w.span * interval '1 second')
        FROM (VALUES
          (1, 'global'::text, '*'::text, p_global, 86400),
          (2, 'day'::text, p_user, p_day, 86400),
          (3, 'minute'::text, p_user, p_minute, 60)
        ) AS w(priority, scope, bucket_key, max_used, span)
        LEFT JOIN mcportal_budget_windows b
          ON b.scope = w.scope AND b.bucket_key = w.bucket_key AND b.reset_at > p_now
        WHERE COALESCE(b.used, 0)::double precision + p_cost > w.max_used
        ORDER BY w.priority
        LIMIT 1;
      IF NOT FOUND THEN
        -- The window reset in between; ask the caller to retry shortly.
        RETURN QUERY SELECT v_scope, p_now + interval '1 second';
      END IF;
    END;
  END
  $fn$`);
  await db.query(
    `INSERT INTO mcportal_meta (key, value) VALUES ('schema_version', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE mcportal_meta.value::int < EXCLUDED.value::int`,
    [SCHEMA_VERSION],
  );
}
