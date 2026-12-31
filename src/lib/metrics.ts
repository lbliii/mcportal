/**
 * In-process operational counters for the admin page and activity logs: outcomes,
 * error codes and timings (including p50/p95) per tool since the server started.
 * In memory and per instance; no account ids or user-supplied text are ever kept here.
 */
import type { Logger, Traffic } from './log.ts';

export const ACTIVITY_INTERVAL_MS = 5 * 60_000;

export interface LatencySummary {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/** Nearest-rank percentile on a non-empty ascending array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** Bounded ring buffer of recent latency samples (ms) for exact p50/p95 without unbounded memory. */
export class LatencyWindow {
  private samples: number[] = [];
  private cursor = 0;
  private cap: number;
  private total = 0;
  private max = 0;

  constructor(cap = 1000) {
    this.cap = cap;
  }

  record(ms: number): void {
    const v = Math.max(0, Math.round(ms));
    this.total++;
    if (v > this.max) this.max = v;
    if (this.samples.length < this.cap) {
      this.samples.push(v);
    } else {
      this.samples[this.cursor] = v;
      this.cursor = (this.cursor + 1) % this.cap;
    }
  }

  summary(): LatencySummary {
    if (this.samples.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      count: this.total,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: this.max,
    };
  }
}

export interface ToolStats {
  calls: number;
  outcomes: Record<string, number>;
  codes: Record<string, number>;
  totalMs: number;
  maxMs: number;
}

interface ActivityBucket {
  tool: string;
  traffic: Traffic;
  calls: number;
  errors: number;
  totalMs: number;
  maxMs: number;
}

interface ConnectionBucket {
  host: string;
  traffic: Traffic;
  count: number;
}

export class ToolMetrics {
  private tools = new Map<string, ToolStats>();
  private latencies = new Map<string, LatencyWindow>();
  private activity = new Map<string, ActivityBucket>();
  private connections = new Map<string, ConnectionBucket>();
  private now: () => number;
  readonly since: number;
  private windowStart: number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.since = now();
    this.windowStart = this.since;
  }

  record(tool: string, outcome: string, ms: number, code?: string, traffic: Traffic = 'local'): void {
    let s = this.tools.get(tool);
    if (!s) {
      if (this.tools.size > 200) return;   // tool names are a small fixed set; guard against surprises
      s = { calls: 0, outcomes: {}, codes: {}, totalMs: 0, maxMs: 0 };
      this.tools.set(tool, s);
      this.latencies.set(tool, new LatencyWindow(500));
    }
    s.calls++;
    s.outcomes[outcome] = (s.outcomes[outcome] ?? 0) + 1;
    if (code) s.codes[code] = (s.codes[code] ?? 0) + 1;
    s.totalMs += ms;
    s.maxMs = Math.max(s.maxMs, ms);
    this.latencies.get(tool)!.record(ms);
    const key = `${tool}:${traffic}`;
    const activity = this.activity.get(key) ?? { tool, traffic, calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
    activity.calls++;
    if (outcome !== 'ok') activity.errors++;
    activity.totalMs += ms;
    activity.maxMs = Math.max(activity.maxMs, ms);
    this.activity.set(key, activity);
  }

  recordConnection(host: string, traffic: Traffic): void {
    const key = `${host}:${traffic}`;
    const connection = this.connections.get(key) ?? { host, traffic, count: 0 };
    connection.count++;
    this.connections.set(key, connection);
  }

  /** Interval deltas, never lifetime counters; quiet windows emit nothing. No account ids. */
  flushActivity(log: Logger): void {
    const now = this.now();
    const windowMs = Math.max(0, now - this.windowStart);
    for (const connection of this.connections.values()) log.info('protocol.connections', { ...connection, windowMs });
    for (const { totalMs, ...activity } of this.activity.values()) {
      log.info('activity.calls', { ...activity, windowMs, avgMs: Math.round(totalMs / activity.calls), errorRate: activity.errors / activity.calls });
    }
    this.connections.clear();
    this.activity.clear();
    this.windowStart = now;
  }

  /** Per tool, busiest first, with avg, p50, p95 and max time in ms. */
  snapshot(): { since: string; tools: Array<ToolStats & { tool: string; avgMs: number; p50Ms: number; p95Ms: number }> } {
    const tools = [...this.tools].map(([tool, s]) => {
      const lat = this.latencies.get(tool)?.summary() ?? { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
      return { tool, ...structuredClone(s), avgMs: Math.round(s.totalMs / s.calls), p50Ms: lat.p50Ms, p95Ms: lat.p95Ms };
    });
    return { since: new Date(this.since).toISOString(), tools: tools.sort((a, b) => b.calls - a.calls) };
  }
}
