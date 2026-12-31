/**
 * Multi-instance runtime state in Postgres: pending OAuth sign-ins/codes,
 * shared usage budgets, shared fixed-window rate limiters, and worker leases.
 * Every state transition is atomic across replicas and bounded by expiry.
 */
import { randomUUID } from 'node:crypto';
import { sha256Hex } from '../lib/ids.ts';
import type { OAuthCode, OAuthTxn, PendingAuthStore } from '../auth/pending.ts';
import { DAY_MS, DEFAULT_LIMITS, type BudgetLimits, type BudgetSnapshot, type BudgetStore, type BudgetVerdict } from '../lib/budget.ts';
import type { RateLimitStore, RateLimiterFactory } from '../lib/rate-limit.ts';
import type { Queryable } from './schema.ts';
import type { WriteFence } from '../lib/document.ts';
import { AppError } from '../lib/errors.ts';

/** Postgres-backed pending OAuth sign-ins, GitHub states, and single-use codes. Keys are SHA-256 hashes. */
export class PgPendingAuthStore implements PendingAuthStore {
  private db: Queryable;

  constructor(db: Queryable) {
    this.db = db;
  }

  async putTxn(id: string, txn: OAuthTxn): Promise<void> {
    await this.db.query(
      `INSERT INTO mcportal_oauth_pending (kind, id, data, expires_at) VALUES ('txn', $1, $2::jsonb, $3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [sha256Hex(id), JSON.stringify(txn), new Date(txn.expiresAt).toISOString()],
    );
  }

  async getTxn(id: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `SELECT data FROM mcportal_oauth_pending WHERE kind = 'txn' AND id = $1 AND expires_at > $2`,
      [sha256Hex(id), new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async claimTxnDecision(id: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `UPDATE mcportal_oauth_pending
         SET data = jsonb_set(data, '{decided}', 'true'::jsonb)
       WHERE kind = 'txn' AND id = $1 AND expires_at > $2 AND COALESCE((data->>'decided')::boolean, false) = false
       RETURNING data`,
      [sha256Hex(id), new Date(now).toISOString()],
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
      [sha256Hex(ghState), JSON.stringify({ txnId: sha256Hex(txnId) }), new Date(expiresAt).toISOString()],
    );
  }

  async consumeCallback(ghState: string, now: number): Promise<OAuthTxn | undefined> {
    const { rows } = await this.db.query<{ data: OAuthTxn }>(
      `WITH state AS (
        DELETE FROM mcportal_oauth_pending
        WHERE kind = 'gh_state' AND id = $1 AND expires_at > $2
        RETURNING data
      )
      DELETE FROM mcportal_oauth_pending
      WHERE kind = 'txn' AND id IN (SELECT data->>'txnId' FROM state) AND expires_at > $2
      RETURNING data`,
      [sha256Hex(ghState), new Date(now).toISOString()],
    );
    return rows[0]?.data;
  }

  async putCode(code: string, record: OAuthCode): Promise<void> {
    await this.db.query(
      `INSERT INTO mcportal_oauth_pending (kind, id, data, expires_at) VALUES ('code', $1, $2::jsonb, $3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [sha256Hex(code), JSON.stringify(record), new Date(record.expiresAt).toISOString()],
    );
  }

  async consumeCode(code: string, now: number): Promise<OAuthCode | undefined> {
    const { rows } = await this.db.query<{ data: OAuthCode }>(
      `DELETE FROM mcportal_oauth_pending
       WHERE kind = 'code' AND id = $1 AND expires_at > $2
       RETURNING data`,
      [sha256Hex(code), new Date(now).toISOString()],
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

  /** Charge all windows in one database round trip; conditional row upserts make the charge all-or-nothing. */
  async take(userId: string, cost: number): Promise<BudgetVerdict> {
    const now = this.now();
    const { rows } = await this.db.query<{ denied_scope: 'global' | 'day' | 'minute'; denied_until: string | Date }>(
      `SELECT denied_scope, denied_until FROM mcportal_charge_budget($1, $2, $3, $4, $5, $6)`,
      [userId, cost, new Date(now).toISOString(), this.limits.perMinute, this.limits.perDay, this.limits.globalPerDay],
    );
    const denied = rows[0];
    if (!denied) return { ok: true };
    const until = new Date(denied.denied_until).getTime();
    return { ok: false, scope: denied.denied_scope, retryAfterSeconds: Math.max(1, Math.ceil((until - now) / 1000)) };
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
      `WITH candidates AS (
         SELECT scope, bucket_key FROM mcportal_budget_windows WHERE reset_at <= $1 FOR UPDATE SKIP LOCKED
       ), gone AS (
         DELETE FROM mcportal_budget_windows b USING candidates c
         WHERE b.scope = c.scope AND b.bucket_key = c.bucket_key RETURNING 1
       )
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
      [this.bucket, sha256Hex(key), nextResetIso, nowIso],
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
  /**
   * Try to acquire the lease for ttlMs. Returns the holding, or null when it is held.
   * If the same owner already holds it, the existing lease is extended and null is
   * returned: the caller must not start a second concurrent pass.
   */
  acquire(ttlMs: number): Promise<HeldLease | null>;
}

export interface HeldLease {
  readonly fence: WriteFence;
  /** Extend this acquisition only if it is still current and unexpired. False means it was lost. */
  renew(): Promise<boolean>;
  /** Release this acquisition; a newer holder's lease is left alone. */
  release(): Promise<void>;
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

  async acquire(ttlMs: number): Promise<HeldLease | null> {
    const token = randomUUID();
    const iso = (ms: number) => new Date(ms).toISOString();
    const now = this.now();
    const { rows } = await this.db.query<{ token: string }>(
      `INSERT INTO mcportal_leases AS l (name, owner, token, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE
         SET owner = EXCLUDED.owner,
             token = CASE WHEN l.expires_at > $5 AND l.owner = EXCLUDED.owner THEN l.token ELSE EXCLUDED.token END,
             expires_at = CASE WHEN l.expires_at > $5 AND l.owner = EXCLUDED.owner THEN GREATEST(l.expires_at, EXCLUDED.expires_at) ELSE EXCLUDED.expires_at END
         WHERE l.expires_at <= $5 OR l.owner = EXCLUDED.owner
       RETURNING token`,
      [this.name, this.owner, token, iso(now + ttlMs), iso(now)],
    );
    if (rows[0]?.token !== token) return null;
    let released = false;
    const renew = async (): Promise<boolean> => {
      if (released) return false;
      const at = this.now();
      const result = await this.db.query<{ name: string }>(
        `UPDATE mcportal_leases SET expires_at = $4
         WHERE name = $1 AND owner = $2 AND token = $3 AND expires_at > $5
         RETURNING name`,
        [this.name, this.owner, token, iso(at + ttlMs), iso(at)],
      );
      return result.rows.length > 0;
    };
    const fence: WriteFence = {
      name: this.name,
      owner: this.owner,
      token,
      now: this.now,
      assertHeld: async () => {
        if (released) throw new AppError('conflict', 'The watch worker lost its lease');
        const result = await this.db.query(
          `SELECT 1 FROM mcportal_leases WHERE name = $1 AND owner = $2 AND token = $3 AND expires_at > $4`,
          [this.name, this.owner, token, iso(this.now())],
        );
        if (!result.rows.length) throw new AppError('conflict', 'The watch worker lost its lease');
      },
    };
    return {
      fence,
      renew,
      release: async () => {
        released = true;
        await this.db.query(
          `DELETE FROM mcportal_leases WHERE name = $1 AND owner = $2 AND token = $3`,
          [this.name, this.owner, token],
        );
      },
    };
  }
}
