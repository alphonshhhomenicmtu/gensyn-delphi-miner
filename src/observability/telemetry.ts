import fs from "node:fs";
import path from "node:path";
import type { DaemonHeartbeat } from "../types.js";

export type TelemetryLevel = "info" | "warn" | "error";

export type TelemetryEventType =
  | "cycle_start"
  | "cycle_complete"
  | "cycle_error"
  | "http_retry"
  | "http_rate_limited"
  | "circuit_breaker_open"
  | "source_verified"
  | "evidence_scored"
  | "evidence_dedup_blocked"
  | "submission_sent"
  | "submission_verdict"
  | "dlq_enqueued"
  | "dlq_replayed"
  | "dlq_rescheduled"
  | "dlq_exhausted"
  | "inbox_accepted"
  | "inbox_rejected"
  | "daemon_heartbeat"
  | "daemon_backoff"
  | "daemon_stopped";

export interface TelemetryEvent {
  ts: string;
  level: TelemetryLevel;
  event: TelemetryEventType;
  data: Record<string, unknown>;
}

export interface TelemetrySummary {
  totalEvents: number;
  cyclesCompleted: number;
  cycleErrors: number;
  httpRetries: number;
  rateLimitsHit: number;
  circuitBreakerTrips: number;
  dedupBlocks: number;
  dlqEnqueued: number;
  dlqReplayed: number;
  inboxAccepted: number;
  inboxRejected: number;
  lastEventAt: string | null;
  recentEvents: TelemetryEvent[];
}

export class TelemetryLogger {
  private readonly dataDir: string;
  private readonly telemetryPath: string;
  private readonly heartbeatPath: string;
  private readonly enabled: boolean;

  constructor(dataDir: string, opts: { enabled?: boolean } = {}) {
    this.dataDir = dataDir;
    this.enabled = opts.enabled ?? true;
    this.telemetryPath = path.join(dataDir, "telemetry.jsonl");
    this.heartbeatPath = path.join(dataDir, "heartbeat.json");
    if (this.enabled) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
  }

  getTelemetryPath(): string {
    return this.telemetryPath;
  }

  getHeartbeatPath(): string {
    return this.heartbeatPath;
  }

  emit(
    level: TelemetryLevel,
    event: TelemetryEventType,
    data: Record<string, unknown> = {},
  ): void {
    if (!this.enabled) return;
    const entry: TelemetryEvent = {
      ts: new Date().toISOString(),
      level,
      event,
      data,
    };
    try {
      fs.appendFileSync(this.telemetryPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // Never crash the mining loop because of telemetry disk I/O errors.
    }
  }

  writeHeartbeat(heartbeat: DaemonHeartbeat): void {
    if (!this.enabled) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmpPath = `${this.heartbeatPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(heartbeat, null, 2)}\n`, "utf8");
      fs.renameSync(tmpPath, this.heartbeatPath);
    } catch {
      // Heartbeat writes are best-effort.
    }
  }
}

export function readHeartbeat(dataDir: string): DaemonHeartbeat | null {
  const hbPath = path.join(dataDir, "heartbeat.json");
  try {
    if (!fs.existsSync(hbPath)) return null;
    const raw = fs.readFileSync(hbPath, "utf8");
    return JSON.parse(raw) as DaemonHeartbeat;
  } catch {
    return null;
  }
}

export function summarizeTelemetry(
  dataDir: string,
  recentLimit = 10,
): TelemetrySummary {
  const telemetryPath = path.join(dataDir, "telemetry.jsonl");
  const summary: TelemetrySummary = {
    totalEvents: 0,
    cyclesCompleted: 0,
    cycleErrors: 0,
    httpRetries: 0,
    rateLimitsHit: 0,
    circuitBreakerTrips: 0,
    dedupBlocks: 0,
    dlqEnqueued: 0,
    dlqReplayed: 0,
    inboxAccepted: 0,
    inboxRejected: 0,
    lastEventAt: null,
    recentEvents: [],
  };

  if (!fs.existsSync(telemetryPath)) return summary;

  try {
    const raw = fs.readFileSync(telemetryPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const tail: TelemetryEvent[] = [];

    for (const line of lines) {
      let parsed: TelemetryEvent;
      try {
        parsed = JSON.parse(line) as TelemetryEvent;
      } catch {
        continue;
      }
      summary.totalEvents += 1;
      summary.lastEventAt = parsed.ts ?? summary.lastEventAt;
      if (parsed.event === "cycle_complete") summary.cyclesCompleted += 1;
      else if (parsed.event === "cycle_error") summary.cycleErrors += 1;
      else if (parsed.event === "http_retry") summary.httpRetries += 1;
      else if (parsed.event === "http_rate_limited") summary.rateLimitsHit += 1;
      else if (parsed.event === "circuit_breaker_open") summary.circuitBreakerTrips += 1;
      else if (parsed.event === "evidence_dedup_blocked") summary.dedupBlocks += 1;
      else if (parsed.event === "dlq_enqueued") summary.dlqEnqueued += 1;
      else if (parsed.event === "dlq_replayed") summary.dlqReplayed += 1;
      else if (parsed.event === "inbox_accepted") summary.inboxAccepted += 1;
      else if (parsed.event === "inbox_rejected") summary.inboxRejected += 1;

      tail.push(parsed);
      if (tail.length > recentLimit) tail.shift();
    }
    summary.recentEvents = tail;
  } catch {
    // Ignore read errors on corrupted log files.
  }

  return summary;
}
