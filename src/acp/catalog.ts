import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { buildAntigravityCatalog, type AntigravityCatalog } from "../models/grouping.ts";
import { ANTIGRAVITY_MODELS, ANTIGRAVITY_ROUTING } from "../models/models.ts";
import type { ModelInfoRaw } from "../types/types.ts";
import { redactSecrets } from "../utils/security.ts";
import type { AcpConfigOption, AcpModelInfo } from "./protocol.ts";
import { AcpClient } from "./process.ts";
import {
  computeScopedAccountHash,
  snapshotActiveAgyProfile,
  type AgyProfileSnapshot,
} from "./profiles.ts";
import { resolveAgyBinary, resolveQuotaWarningPercent } from "./transport.ts";

const CLI_COMMAND_TIMEOUT_MS = 15_000;
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][\w-]+$/;

export type AcpDiscoveredModels = {
  catalog: AntigravityCatalog;
  rawModels: AcpModelInfo[];
  configOptions?: AcpConfigOption[];
  agentVersion?: string;
  tierName?: string;
};

const fallbackCatalog = (): AntigravityCatalog => ({
  models: ANTIGRAVITY_MODELS,
  routing: { ...ANTIGRAVITY_ROUTING },
});

/**
 * Parse tab-separated `agy models` output into ACP model descriptors.
 * Example line: `gemini-4-neon-high\tGemini 4 Neon (High)`
 */
export function parseAgyModelsOutput(output: string): AcpModelInfo[] {
  const models: AcpModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIndex = line.indexOf("\t");
    if (tabIndex <= 0) continue;
    const modelId = line.slice(0, tabIndex).trim();
    const name = line.slice(tabIndex + 1).trim();
    if (!modelId || !name || !/^[a-z0-9][a-z0-9_.-]*$/i.test(modelId)) continue;
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    models.push({ modelId, name });
  }
  return models;
}

/**
 * Convert ACP advertised models (`availableModels` or `agy models`) into a Pi
 * Antigravity catalog using the existing grouping/routing logic.
 */
export function buildCatalogFromAcpModels(models: readonly AcpModelInfo[]): AntigravityCatalog {
  const rawModels: Record<string, ModelInfoRaw> = {};
  for (const model of models) {
    if (!model.modelId) continue;
    const lower = `${model.modelId} ${model.name}`.toLowerCase();
    const supportsThinking =
      /-(low|medium|high|xhigh|extra-high|extra-low|minimal|thinking)$/.test(model.modelId) ||
      /\((low|medium|high|xhigh|extra|thinking)\)/i.test(model.name) ||
      lower.includes("orchestrator");
    rawModels[model.modelId] = {
      displayName: model.name || model.modelId,
      supportsThinking,
      supportsImages: true,
    };
  }
  return buildAntigravityCatalog(rawModels, fallbackCatalog());
}

function runAgySubcommand(
  args: string[],
  options?: {
    binary?: string;
    profile?: string;
    profileSnapshot?: AgyProfileSnapshot;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const binary = options?.binary ?? resolveAgyBinary();
  if (!binary) {
    return Promise.reject(
      new Error(
        "Official `agy` CLI not found on PATH. Install Antigravity CLI (`agy`) and run `agy login`.",
      ),
    );
  }
  const timeoutMs = options?.timeoutMs ?? CLI_COMMAND_TIMEOUT_MS;
  const snap = options?.profileSnapshot ?? snapshotActiveAgyProfile({ profile: options?.profile });

  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error(`agy ${args[0] ?? ""} aborted`));
      return;
    }
    const child = spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: snap.home,
      env: snap.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (
      err: Error | null,
      result?: { stdout: string; stderr: string; code: number | null },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(result!);
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish(new Error(`agy ${args[0] ?? ""} aborted`));
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    if (options?.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.once("error", (err) => {
      finish(new Error(`Failed to run ${binary} ${args.join(" ")}: ${err.message}`));
    });
    child.once("close", (code) => {
      finish(null, { stdout, stderr, code });
    });
  });
}

/**
 * Discover available models via the official `agy` CLI without touching direct
 * consumer HTTP endpoints. Uses `agy models` first, falling back to an ACP
 * `initialize` + `session/new` probe if needed.
 */
export async function discoverAcpModels(options?: {
  binary?: string;
  cwd?: string;
  profile?: string;
  signal?: AbortSignal;
}): Promise<AcpDiscoveredModels> {
  const snap = snapshotActiveAgyProfile({ profile: options?.profile });
  try {
    const res = await runAgySubcommand(["models"], {
      binary: options?.binary,
      profileSnapshot: snap,
      signal: options?.signal,
    });
    if (res.code === 0) {
      const parsed = parseAgyModelsOutput(res.stdout);
      if (parsed.length > 0) {
        return {
          catalog: buildCatalogFromAcpModels(parsed),
          rawModels: parsed,
        };
      }
    }
  } catch {
    // Fall through to ACP probe.
  }

  const client = new AcpClient({ binary: options?.binary, cwd: options?.cwd, env: snap.env });
  try {
    const init = await client.start(options?.signal);
    const session = await client.newSession(
      { cwd: options?.cwd || process.cwd(), mcpServers: [] },
      options?.signal,
    );
    const rawModels = session.models?.availableModels ?? [];
    await client.closeSession(session.sessionId);
    if (rawModels.length === 0) {
      throw new Error("Antigravity ACP returned an empty model list");
    }
    const tierObj = (session._meta as { antigravity?: { tier?: { name?: string } } } | undefined)
      ?.antigravity?.tier;
    return {
      catalog: buildCatalogFromAcpModels(rawModels),
      rawModels,
      configOptions: session.configOptions,
      agentVersion: init.agentInfo?.version,
      tierName: typeof tierObj?.name === "string" ? tierObj.name : undefined,
    };
  } finally {
    await client.stop();
  }
}

function progressBar(percent: number | undefined, width = 20): string {
  if (percent === undefined || !Number.isFinite(percent)) return `[${"?".repeat(width)}]`;
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

function formatReset(resetIso: string | undefined): string {
  if (!resetIso) return "";
  const ts = Date.parse(resetIso);
  if (!Number.isFinite(ts)) return resetIso;
  const delta = ts - Date.now();
  if (delta <= 0) return "now";
  const totalMin = Math.round(delta / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/**
 * Format tab-separated `agy usage` output into a readable summary, highlighting
 * pools at or below `warningPercent` with `[LOW QUOTA]`.
 */
export function formatAgyUsageOutput(
  stdout: string,
  warningPercent = resolveQuotaWarningPercent(),
): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const pools = new Map<
    string,
    Array<{ label: string; pctText: string; pct?: number; reset?: string }>
  >();
  for (const line of lines) {
    const parts = line.split("\t").map((p) => p.trim());
    if (parts.length < 3) continue;
    const [pool, label, pctText, reset] = parts;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctText);
    const pct = pctMatch ? Number(pctMatch[1]) : undefined;
    const bucket = pools.get(pool) ?? [];
    bucket.push({ label, pctText, pct, reset: reset || undefined });
    pools.set(pool, bucket);
  }

  if (pools.size === 0) {
    return lines.length > 0 ? lines.join("\n") : "No usage data reported by `agy usage`.";
  }

  const out: string[] = ["Antigravity Usage (via agy CLI)"];
  for (const [pool, rows] of pools) {
    out.push("");
    out.push(pool);
    for (const row of rows) {
      const resetText = row.reset ? ` (resets in ${formatReset(row.reset)})` : "";
      const lowTag =
        warningPercent > 0 && row.pct !== undefined && row.pct <= warningPercent
          ? " [LOW QUOTA]"
          : "";
      out.push(`  ${row.label}: ${progressBar(row.pct)} ${row.pctText}${lowTag}${resetText}`);
    }
  }
  return out.join("\n");
}

/**
 * Fetch quota usage through the official `agy usage` command.
 */
export async function fetchAcpUsage(options?: {
  binary?: string;
  profile?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const res = await runAgySubcommand(["usage"], {
    binary: options?.binary,
    profile: options?.profile,
    signal: options?.signal,
  });
  if (res.code !== 0) {
    const detail = redactSecrets((res.stderr || res.stdout).trim());
    throw new Error(detail || `agy usage exited with code ${res.code ?? "unknown"}`);
  }
  return formatAgyUsageOutput(res.stdout);
}

/**
 * Format `agy models` output for `/antigravity.models` in ACP mode.
 */
export function formatAcpModelsList(models: readonly AcpModelInfo[]): string {
  if (models.length === 0) {
    return "No models returned by `agy models`.";
  }
  const catalog = buildCatalogFromAcpModels(models);
  const lines: string[] = [
    `Antigravity Models via agy ACP (${catalog.models.length} grouped / ${models.length} runtime variants):`,
    "",
  ];
  for (const m of catalog.models) {
    const levels = m.thinkingLevelMap
      ? Object.entries(m.thinkingLevelMap)
          .filter(([, mapped]) => mapped !== null)
          .map(([level]) => level)
      : [];
    const suffix = levels.length > 0 ? ` [${levels.join(", ")}]` : "";
    lines.push(`  antigravity/${m.id} — ${m.name}${suffix}`);
  }
  return lines.join("\n");
}

/**
 * Run `agy acp --login` for interactive authentication via the official CLI.
 */
export async function runAgyLogin(options?: {
  binary?: string;
  profile?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}): Promise<void> {
  const snap = snapshotActiveAgyProfile({ profile: options?.profile });
  options?.onProgress?.(
    snap.name === "default"
      ? "Launching official `agy acp --login` authentication…"
      : `Launching official \`agy acp --login\` for profile "${snap.name}"…`,
  );
  const res = await runAgySubcommand(["acp", "--login"], {
    binary: options?.binary,
    profileSnapshot: snap,
    signal: options?.signal,
    timeoutMs: 5 * 60_000,
  });
  if (res.code !== 0) {
    const detail = redactSecrets((res.stderr || res.stdout).trim());
    throw new Error(
      detail ||
        `agy acp --login exited with code ${res.code ?? "unknown"}. Run \`agy login\` in your terminal.`,
    );
  }
}

/**
 * Extract a privacy-preserving SHA-256 account hash from `agy login --status` output
 * so cached session links stay isolated across Antigravity account switches.
 */
export function parseAgyAccountHash(statusOutput: string): string | undefined {
  const email = /[\w.+-]+@[\w.-]+/.exec(statusOutput)?.[0];
  return email ? createHash("sha256").update(email.toLowerCase()).digest("hex") : undefined;
}

export function parseAgyEmail(statusOutput: string): string | undefined {
  return /[\w.+-]+@[\w.-]+/.exec(statusOutput)?.[0];
}

export async function getAgyLoginStatus(options?: {
  binary?: string;
  profile?: string;
  profileSnapshot?: AgyProfileSnapshot;
  signal?: AbortSignal;
}): Promise<{
  signedIn: boolean;
  profile: string;
  accountHash?: string;
  email?: string;
  error?: string;
}> {
  const snap = options?.profileSnapshot ?? snapshotActiveAgyProfile({ profile: options?.profile });
  try {
    const res = await runAgySubcommand(["login", "--status"], {
      binary: options?.binary,
      profileSnapshot: snap,
      signal: options?.signal,
      timeoutMs: 10_000,
    });
    if (res.code !== 0) {
      return {
        signedIn: false,
        profile: snap.name,
        error:
          redactSecrets((res.stderr || res.stdout).trim()) ||
          (snap.name === "default"
            ? "Signed out"
            : `Profile "${snap.name}" is signed out. Run HOME="${snap.home}" agy login`),
      };
    }
    const emailHash = parseAgyAccountHash(res.stdout);
    return {
      signedIn: true,
      profile: snap.name,
      accountHash: computeScopedAccountHash(snap.name, emailHash),
      email: parseAgyEmail(res.stdout),
    };
  } catch (error) {
    return {
      signedIn: false,
      profile: snap.name,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * Permanently delete a saved Antigravity conversation by ID using `agy conversations clean --yes <id>`.
 */
export async function cleanAgyConversation(
  sessionId: string,
  options?: {
    binary?: string;
    profile?: string;
    profileSnapshot?: AgyProfileSnapshot;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  if (!SAFE_CONVERSATION_ID_RE.test(sessionId)) return false;
  try {
    const res = await runAgySubcommand(["conversations", "clean", "--yes", sessionId], {
      binary: options?.binary,
      profile: options?.profile,
      profileSnapshot: options?.profileSnapshot,
      signal: options?.signal,
      timeoutMs: 15_000,
    });
    return res.code === 0;
  } catch {
    return false;
  }
}
