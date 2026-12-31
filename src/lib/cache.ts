/**
 * In-memory TTL cache with a total size budget and operational metrics (hit rate
 * and upstream fetch latency p50/p95). Each source declares a freshness window;
 * force=true bypasses the cache. Concurrent requests for the same key share one
 * outbound fetch.
 */
import { LatencyWindow, type LatencySummary } from './metrics.ts';

interface Entry {
  value: unknown;
  storedAt: number;
  expiresAt: number;
  bytes: number;
}

export interface Cached<T> {
  value: T;
  cached: boolean;
  fetchedAt: string;
}

export interface CacheStats {
  hits: number;
  misses: number;
  coalesced: number;
  hitRate: number;
  entries: number;
  bytes: number;
  maxBytes: number;
  fetchLatency: LatencySummary;
}

export interface CacheOptions {
  maxEntries?: number;
  /** Approximate memory ceiling across all cached values. Defaults to 48 MB. */
  maxBytes?: number;
  now?: () => number;
}

export class TtlCache {
  private entries = new Map<string, Entry>();
  private inflight = new Map<string, Promise<unknown>>();
  private maxEntries: number;
  private maxBytes: number;
  private bytes = 0;
  private now: () => number;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private fetchLatency = new LatencyWindow(1000);

  constructor(options: CacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 500;
    this.maxBytes = options.maxBytes ?? 48 * 1024 * 1024;
    this.now = options.now ?? Date.now;
  }

  get size(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }

  stats(): CacheStats {
    const lookups = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
      hitRate: lookups > 0 ? Math.round((this.hits / lookups) * 1000) / 1000 : 0,
      entries: this.entries.size,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      fetchLatency: this.fetchLatency.summary(),
    };
  }

  /** Inspect a fresh value without fetching, extending its TTL or changing eviction order. */
  peek<T>(key: string): Cached<T> | undefined {
    const hit = this.entries.get(key);
    if (!hit || hit.expiresAt <= this.now()) return undefined;
    return { value: hit.value as T, cached: true, fetchedAt: new Date(hit.storedAt).toISOString() };
  }

  async get<T>(key: string, ttlSeconds: number, load: () => Promise<T>, force = false): Promise<Cached<T>> {
    const hit = this.entries.get(key);
    if (!force && hit && hit.expiresAt > this.now()) {
      this.hits++;
      return { value: hit.value as T, cached: true, fetchedAt: new Date(hit.storedAt).toISOString() };
    }
    let pending = this.inflight.get(key) as Promise<T> | undefined;
    const isLeader = !pending;
    if (isLeader) {
      this.misses++;
      const started = this.now();
      pending = load().then((value) => {
        this.fetchLatency.record(this.now() - started);
        return value;
      });
      this.inflight.set(key, pending);
    } else {
      this.coalesced++;
    }
    try {
      const value = await pending!;
      const storedAt = this.now();
      if (isLeader) {
        this.set(key, { value, storedAt, expiresAt: storedAt + ttlSeconds * 1000, bytes: 2 * JSON.stringify(value ?? null).length });
      }
      return { value, cached: false, fetchedAt: new Date(storedAt).toISOString() };
    } finally {
      if (isLeader) this.inflight.delete(key);
    }
  }

  private set(key: string, entry: Entry): void {
    const old = this.entries.get(key);
    if (old) {
      this.bytes -= old.bytes;
      this.entries.delete(key);
    }
    if (entry.bytes > this.maxBytes) return; // never cache something bigger than the whole budget
    this.entries.set(key, entry);
    this.bytes += entry.bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldestKey, oldest] = this.entries.entries().next().value as [string, Entry];
      this.entries.delete(oldestKey);
      this.bytes -= oldest.bytes;
    }
  }
}
