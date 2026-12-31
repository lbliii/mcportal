/**
 * Multi-instance runtime state in Postgres: pending OAuth sign-ins/codes,
 * shared usage budgets, shared fixed-window rate limiters, and worker leases.
 * Every state transition is atomic across replicas and bounded by expiry.
 */
import { randomUUID } from 'node:crypto';
import type { OAuthCode, OAuthTxn, PendingAuthStore } from '../auth/pending.ts';
import { DAY_MS, DEFAULT_LIMITS, MINUTE_MS, type BudgetLimits, type BudgetSnapshot, type BudgetStore, type BudgetVerdict } from '../lib/budget.ts';
import type { RateLimitStore, RateLimiterFactory } from '../lib/rate-limit.ts';
import { transaction, type Queryable } from './schema.ts';

/** Postgres-backed pending OAuth sign-ins, GitHub states, and single-use codes. */
export class PgPendingAuthStore implements PendingAuthStore {
  private db: Queryable;

  constructor(db: Queryable) {
    this.db = db;
  }

  async putTxn(id: string, txn: OAuthTxn): Promise<void> {
    await this.db.query(
      `INSERT INTO mcportal_oauth_pending (kind, id, data, expires_at) VALUES ('txn', $1, $2::jsonb, $3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [id, JSON.stringify(txn), new Date(txn.expiresAt).toISOString()],
    );
  }

  async getTxn(id: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `SELECT data FROM mcportal_oauth_pending WHERE kind = 'txn' AND id = $1 AND expires_at > $2`,
      [id, new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async claimTxnDecision(id: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `UPDATE mcportal_oauth_pending
         SET data = jsonb_set(data, '{decided}', 'true'::jsonb)
       WHERE kind = 'txn' AND id = $1 AND expires_at > $2 AND COALESCE((data->>'decided')::boolean, false) = false
       RETURNING data`,
      [id, new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async deleteTxn(id: string): Promise<void> {
    await this.db.query(`DELETE FROM mcportal_oauth_pending WHERE kind = 'txn' AND id = $1`, [id]);
  }

  async putGithubState(ghState: string, txnId: string, expiresAt: number): Promise<void> {
    await this.db.query(
      `INSERT INTO mcportal_oauth_pending (kind, id, data, expires_at) VALUES ('gh_state', $1, $2::jsonb, $3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [ghState, JSON.stringify({ txnId }), new Date(expiresAt).toISOString()],
    );
  }

  async consumeGithubState(ghState: string, now: number): Promise<string | undefined> {
    const { rows } = await this.db.query<{ data: { txnId?: string } }>(
      `DELETE FROM mcportal_oauth_pending
       WHERE kind = 'gh_state' AND id = $1 AND expires_at > $2
       RETURNING data`,
      [ghState, new Date(now).toISOString()],
    );
    return rows[0]?.data?.txnId;
  }

  async consumeTxn(id: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `DELETE FROM mcportal_oauth_pending
       WHERE kind = 'txn' AND id = $1 AND expires_at > $2
       RETURNING data`,
      [id, new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async putCode(code: string, record: OAuthCode): Promise<void> {
    await this.db.query(
      `INSERT INTO mcportal_oauth_pending (kind, id, data, expires_at) VALUES ('code', $1, $2::jsonb, $3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [code, JSON.stringify(record), new Date(record.expiresAt).toISOString()],
    );
  }

  async consumeCode(code: string, now: number): Promise<OAuthCode | undefined> {
    const { rows } = await this.db.query<{ data: OAuthCode }>(
      `DELETE FROM mcportal_oauth_pending
       WHERE kind = 'code' AND id = $1 AND expires_at > $2
       RETURNING data`,
      [code, new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async prune(now: number): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `WITH gone AS (DELETE FROM mcportal_oauth_pending WHERE expires_at <= $1 RETURNING 1)
       SELECT count(*)::text AS count FROM gone`,
      [new Date(now).toISOString()],
    );
    return Number(rows[0]?.count ?? 0);
  }
}

/** Postgres-backed shared usage budget: atomic check-and-charge across global, daily and per-minute windows. */
export class PgUsageBudget implements BudgetStore {
  private db: Queryable;
  readonly limits: BudgetLimits;
  private now: () => number;

  constructor(db: Queryable, limits: Partial<BudgetLimits> = {}, now: () => number = Date.now) {
    this.db = db;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
  }

  async take(userId: string, cost: number): Promise<BudgetVerdict> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    return transaction(this.db, async (tx) => {
      // Lock in fixed order (global, then user) so concurrent transactions never deadlock.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['budget:global']);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`budget:user:${userId}`]);

      const readWindow = async (scope: 'global' | 'day' | 'minute', key: string, spanMs: number) => {
        const { rows } = await tx.query<{ used: number; reset_at: string | Date }>(
          `SELECT used, reset_at FROM mcportal_budget_windows WHERE scope = $1 AND bucket_key = $2`,
          [scope, key],
        );
        const row = rows[0];
        const resetAt = row ? new Date(row.reset_at).getTime() : 0;
        if (!row || resetAt <= now) return { used: 0, resetAt: now + spanMs };
        return { used: Number(row.used), resetAt };
      };

      const g = await readWindow('global', '*', DAY_MS);
      const d = await readWindow('day', userId, DAY_MS);
      const m = await readWindow('minute', userId, MINUTE_MS);
      const wait = (resetAt: number) => Math.max(1, Math.ceil((resetAt - now) / 1000));

      if (g.used + cost > this.limits.globalPerDay) return { ok: false, scope: 'global', retryAfterSeconds: wait(g.resetAt) };
      if (d.used + cost > this.limits.perDay) return { ok: false, scope: 'day', retryAfterSeconds: wait(d.resetAt) };
      if (m.used + cost > this.limits.perMinute) return { ok: false, scope: 'minute', retryAfterSeconds: wait(m.resetAt) };

      const upsert = async (scope: 'global' | 'day' | 'minute', key: string, used: number, resetAt: number) => {
        await tx.query(
          `INSERT INTO mcportal_budget_windows (scope, bucket_key, used, reset_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (scope, bucket_key) DO UPDATE SET used = EXCLUDED.used, reset_at = EXCLUDED.reset_at`,
          [scope, key, used, new Date(resetAt).toISOString()],
        );
      };
      await upsert('global', '*', g.used + cost, g.resetAt);
      await upsert('day', userId, d.used + cost, d.resetAt);
      await upsert('minute', userId, m.used + cost, m.resetAt);
      void nowIso;
      return { ok: true };
    });
  }

  async snapshot(top = 20): Promise<BudgetSnapshot> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const [globalRes, dayRes] = await Promise.all([
      this.db.query<{ used: number; reset_at: string | Date }>(
        `SELECT used, reset_at FROM mcportal_budget_windows WHERE scope = 'global' AND bucket_key = '*' AND reset_at > $1`,
        [nowIso],
      ),
      this.db.query<{ bucket_key: string; used: number }>(
        `SELECT bucket_key, used FROM mcportal_budget_windows WHERE scope = 'day' AND reset_at > $1 ORDER BY used DESC LIMIT $2`,
        [nowIso, top],
      ),
    ]);
    const g = globalRes.rows[0];
    return {
      limits: { ...this.limits },
      global: g ? { used: Number(g.used), resetsAt: new Date(g.reset_at).toISOString() } : { used: 0, resetsAt: new Date(now + DAY_MS).toISOString() },
      today: dayRes.rows.map((r) => ({ userId: r.bucket_key, used: Number(r.used) })),
    };
  }

  async prune(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `WITH gone AS (DELETE FROM mcportal_budget_windows WHERE reset_at <= $1 RETURNING 1)
       SELECT count(*)::text AS count FROM gone`,
      [new Date(this.now()).toISOString()],
    );
    return Number(rows[0]?.count ?? 0);
  }
}

/** Postgres-backed fixed-window rate limiter: one atomic SQL upsert per check. */
export class PgRateLimiter implements RateLimitStore {
  private db: Queryable;
  private bucket: string;
  private limit: number;
  private windowMs: number;
  private now: () => number;

  constructor(db: Queryable, bucket: string, limit: number, windowMs: number, now: () => number = Date.now) {
    this.db = db;
    this.bucket = bucket;
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  async take(key: string): Promise<boolean> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const nextResetIso = new Date(now + this.windowMs).toISOString();
    const { rows } = await this.db.query<{ count: number }>(
      `INSERT INTO mcportal_rate_limits (bucket, key, count, reset_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (bucket, key) DO UPDATE
         SET count = CASE WHEN mcportal_rate_limits.reset_at <= $4 THEN 1 ELSE mcportal_rate_limits.count + 1 END,
             reset_at = CASE WHEN mcportal_rate_limits.reset_at <= $4 THEN $3 ELSE mcportal_rate_limits.reset_at END
       RETURNING count`,
      [this.bucket, key, nextResetIso, nowIso],
    );
    return Number(rows[0]?.count ?? 0) <= this.limit;
  }

  async prune(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `WITH gone AS (DELETE FROM mcportal_rate_limits WHERE reset_at <= $1 RETURNING 1)
       SELECT count(*)::text AS count FROM gone`,
      [new Date(this.now()).toISOString()],
    );
    return Number(rows[0]?.count ?? 0);
  }
}

export function pgRateLimiterFactory(db: Queryable, now: () => number = Date.now): RateLimiterFactory {
  return (name, limit, windowMs) => new PgRateLimiter(db, name, limit, windowMs, now);
}

/** A distributed lease for background workers so only one replica runs a pass at a time. */
export interface WorkerLease {
  /** Try to acquire the lease for `ttlMs`. Returns a release function, or null if held by another instance. */
  acquire(ttlMs: number): Promise<(() => Promise<void>) | null>;
}

/** Postgres-backed worker lease using mcportal_leases (safe with pooled connections and crashes). */
export class PgLease implements WorkerLease {
  private db: Queryable;
  private name: string;
  private owner: string;
  private now: () => number;

  constructor(db: Queryable, name: string, options: { owner?: string; now?: () => number } = {}) {
    this.db = db;
    this.name = name;
    this.owner = options.owner ?? randomUUID();
    this.now = options.now ?? Date.now;
  }

  async acquire(ttlMs: number): Promise<(() => Promise<void>) | null> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + ttlMs).toISOString();
    const { rows } = await this.db.query<{ owner: string }>(
      `INSERT INTO mcportal_leases (name, owner, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE
         SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
         WHERE mcportal_leases.expires_at <= $4 OR mcportal_leases.owner = EXCLUDED.owner
       RETURNING owner`,
      [this.name, this.owner, expiresIso, nowIso],
    );
    if (rows[0]?.owner !== this.owner) return null;
    return async () => {
      await this.db.query(`DELETE FROM mcportal_leases WHERE name = $1 AND owner = $2`, [this.name, this.owner]);
    };
  }
}
