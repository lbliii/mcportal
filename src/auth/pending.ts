/**
 * Short-lived OAuth sign-in state: consent transactions, GitHub callback states,
 * and single-use authorization codes. Kept in memory locally and in Postgres
 * (PgPendingAuthStore) when hosted with DATABASE_URL so any replica can finish
 * a sign-in started on another.
 */
import type { Identity } from './store.ts';

export interface OAuthTxn {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource: string;
  browserKey: string;
  decided: boolean;
  expiresAt: number;
}

export interface OAuthCode extends Identity {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAt: number;
}

export interface PendingAuthStore {
  putTxn(id: string, txn: OAuthTxn): Promise<void>;
  /** Read an unexpired txn without consuming it (for browser-binding checks before claiming). */
  getTxn(id: string, now: number): Promise<OAuthTxn | undefined>;
  /** Atomically mark an undecided, unexpired txn as decided and return it, or undefined. */
  claimTxnDecision(id: string, now: number): Promise<OAuthTxn | undefined>;
  deleteTxn(id: string): Promise<void>;
  putGithubState(ghState: string, txnId: string, expiresAt: number): Promise<void>;
  /** Atomically consume a GitHub callback state and return its txnId, or undefined. */
  consumeGithubState(ghState: string, now: number): Promise<string | undefined>;
  /** Atomically consume an unexpired txn on GitHub callback, or undefined. */
  consumeTxn(id: string, now: number): Promise<OAuthTxn | undefined>;
  putCode(code: string, record: OAuthCode): Promise<void>;
  /** Atomically consume a single-use authorization code, or undefined. */
  consumeCode(code: string, now: number): Promise<OAuthCode | undefined>;
  prune(now: number): Promise<number>;
}

const MAX_TXNS = 2000;
const MAX_CODES = 2000;

function setLimited<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

/** In-memory pending OAuth state (local/file mode and tests). */
export class MemoryPendingAuthStore implements PendingAuthStore {
  private txns = new Map<string, OAuthTxn>();
  private githubStates = new Map<string, { txnId: string; expiresAt: number }>();
  private codes = new Map<string, OAuthCode>();

  async putTxn(id: string, txn: OAuthTxn): Promise<void> {
    setLimited(this.txns, id, { ...txn }, MAX_TXNS);
  }

  async getTxn(id: string, now: number): Promise<OAuthTxn | undefined> {
    const txn = this.txns.get(id);
    if (!txn || txn.expiresAt <= now) return undefined;
    return { ...txn };
  }

  async claimTxnDecision(id: string, now: number): Promise<OAuthTxn | undefined> {
    const txn = this.txns.get(id);
    if (!txn || txn.expiresAt <= now || txn.decided) return undefined;
    txn.decided = true;
    return { ...txn };
  }

  async deleteTxn(id: string): Promise<void> {
    this.txns.delete(id);
  }

  async putGithubState(ghState: string, txnId: string, expiresAt: number): Promise<void> {
    setLimited(this.githubStates, ghState, { txnId, expiresAt }, MAX_TXNS);
  }

  async consumeGithubState(ghState: string, now: number): Promise<string | undefined> {
    const entry = this.githubStates.get(ghState);
    this.githubStates.delete(ghState);
    if (!entry || entry.expiresAt <= now) return undefined;
    return entry.txnId;
  }

  async consumeTxn(id: string, now: number): Promise<OAuthTxn | undefined> {
    const txn = this.txns.get(id);
    this.txns.delete(id);
    if (!txn || txn.expiresAt <= now) return undefined;
    return txn;
  }

  async putCode(code: string, record: OAuthCode): Promise<void> {
    setLimited(this.codes, code, { ...record }, MAX_CODES);
  }

  async consumeCode(code: string, now: number): Promise<OAuthCode | undefined> {
    const record = this.codes.get(code);
    this.codes.delete(code);
    if (!record || record.expiresAt <= now) return undefined;
    return record;
  }

  async prune(now: number): Promise<number> {
    let removed = 0;
    for (const [k, v] of this.txns) if (v.expiresAt <= now) { this.txns.delete(k); removed++; }
    for (const [k, v] of this.codes) if (v.expiresAt <= now) { this.codes.delete(k); removed++; }
    for (const [k, v] of this.githubStates) if (v.expiresAt <= now || !this.txns.has(v.txnId)) { this.githubStates.delete(k); removed++; }
    return removed;
  }
}
