import { redactSecrets } from "../utils/security.ts";

export type AcpTurnSource = "new" | "resume" | "load" | "fork" | "active";

export type AcpTurnMetricsSnapshot = {
  readonly model: string;
  readonly thinkingLevel?: string;
  readonly mode: string;
  readonly source: AcpTurnSource;
  readonly firstTokenMs?: number;
  readonly elapsedMs?: number;
  readonly toolsMs: number;
  readonly bridgedTools: number;
  readonly nativeTools: number;
  readonly contextUsed?: number;
  readonly contextSize?: number;
};

/**
 * Per-turn timing and tool-count observer. Records only numeric timings,
 * model/mode settings, and counts — never prompts, arguments, or outputs.
 */
export class AcpTurnMetrics {
  readonly startedAt: number;
  readonly model: string;
  readonly thinkingLevel?: string;
  readonly mode: string;
  readonly source: AcpTurnSource;
  firstTokenMs?: number;
  elapsedMs?: number;
  toolsMs = 0;
  bridgedTools = 0;
  nativeTools = 0;
  contextUsed?: number;
  contextSize?: number;
  private toolParkStartedAt?: number;

  constructor(input: {
    model: string;
    thinkingLevel?: string;
    mode: string;
    source: AcpTurnSource;
    startedAt?: number;
  }) {
    this.model = input.model;
    this.thinkingLevel = input.thinkingLevel;
    this.mode = input.mode;
    this.source = input.source;
    this.startedAt = input.startedAt ?? performance.now();
  }

  markFirstToken(): void {
    if (this.firstTokenMs === undefined) {
      this.firstTokenMs = Math.max(0, Math.round(performance.now() - this.startedAt));
    }
  }

  markToolPark(count: number): void {
    this.bridgedTools += count;
    this.toolParkStartedAt = performance.now();
  }

  markToolResume(): void {
    if (this.toolParkStartedAt !== undefined) {
      this.toolsMs += Math.max(0, Math.round(performance.now() - this.toolParkStartedAt));
      this.toolParkStartedAt = undefined;
    }
  }

  markNativeTool(): void {
    this.nativeTools += 1;
  }

  markContext(used?: number, size?: number): void {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0) {
      this.contextUsed = used;
    }
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      this.contextSize = size;
    }
  }

  finish(): AcpTurnMetricsSnapshot {
    this.elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt));
    return this.snapshot();
  }

  snapshot(): AcpTurnMetricsSnapshot {
    return {
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      mode: this.mode,
      source: this.source,
      firstTokenMs: this.firstTokenMs,
      elapsedMs: this.elapsedMs,
      toolsMs: this.toolsMs,
      bridgedTools: this.bridgedTools,
      nativeTools: this.nativeTools,
      contextUsed: this.contextUsed,
      contextSize: this.contextSize,
    };
  }
}

export type AcpErrorCategory = "quota" | "authentication" | "timeout" | "connection" | "unknown";

/**
 * Classify common ACP failures and attach actionable Pi next-step guidance
 * while preserving the sanitized underlying error detail.
 */
export function explainAcpError(error: unknown): {
  category: AcpErrorCategory;
  message: string;
} {
  const raw = redactSecrets(error instanceof Error ? error.message : String(error));
  if (/quota|rate.?limit|resource.?exhausted|\b429\b/i.test(raw)) {
    const hint = "Run /antigravity.usage to check remaining quota and reset times.";
    return {
      category: "quota",
      message: raw.includes("/antigravity.usage") ? raw : `${raw} (${hint})`,
    };
  }
  if (/unauthenticated|unauthorized|signed out|not logged in|credential|\b401\b/i.test(raw)) {
    const hint = "Run `agy login` or `/antigravity.acp login`, then `/antigravity.refresh`.";
    return {
      category: "authentication",
      message: raw.includes("agy login") ? raw : `${raw} (${hint})`,
    };
  }
  if (/stalled|stopped responding|did not (answer|acknowledge)|timed out/i.test(raw)) {
    const hint = "Run `/antigravity.acp restart` if this persists.";
    return {
      category: "timeout",
      message: raw.includes("/antigravity.acp restart") ? raw : `${raw} (${hint})`,
    };
  }
  if (/not found on PATH|not installed|could not start|exited \(code=|closed/i.test(raw)) {
    const hint = "Run `/antigravity.doctor` to check CLI installation and ACP connectivity.";
    return {
      category: "connection",
      message: raw.includes("/antigravity.doctor") ? raw : `${raw} (${hint})`,
    };
  }
  return { category: "unknown", message: raw };
}
