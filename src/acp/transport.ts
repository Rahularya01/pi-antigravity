import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { antigravityEnv } from "../utils/util.ts";

/**
 * Marker API key value used by Pi when the `antigravity` provider runs over
 * the official `agy acp` subprocess.
 */
export const ACP_AUTH_SENTINEL = "antigravity-acp";

export const ACP_MODES = ["default", "accept-edits", "auto", "plan"] as const;
export type AcpMode = (typeof ACP_MODES)[number];

export type AntigravityTransport = "acp";

function truthy(value: string | undefined): boolean {
  return !!value && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    if (process.platform === "win32") return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableNames(base: string): string[] {
  if (process.platform !== "win32") return [base];
  if (/\.(exe|cmd|bat)$/i.test(base)) return [base];
  return [`${base}.exe`, `${base}.cmd`, `${base}.bat`, base];
}

function findInPath(command: string): string | undefined {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const names = executableNames(command);
  for (const dir of dirs) {
    for (const name of names) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return undefined;
}

/**
 * Locate the official `agy` CLI executable.
 * Checks `ANTIGRAVITY_ACP_BIN`, then `$PATH`, then standard user install paths.
 */
export function resolveAgyBinary(): string | undefined {
  const explicit = antigravityEnv("ACP_BIN")?.trim();
  if (explicit) {
    if (isAbsolute(explicit) || explicit.includes("/") || explicit.includes("\\")) {
      return isExecutableFile(explicit) ? explicit : undefined;
    }
    return findInPath(explicit);
  }
  const fromPath = findInPath("agy");
  if (fromPath) return fromPath;

  const home = homedir();
  const fallbackDirs =
    process.platform === "win32"
      ? [join(home, ".local", "bin"), join(home, "AppData", "Local", "Programs", "agy")]
      : [join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];

  for (const dir of fallbackDirs) {
    for (const name of executableNames("agy")) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return undefined;
}

/**
 * `pi-antigravity` strictly uses the official `agy acp` transport and never
 * falls back to direct third-party OAuth or Cloud Code Assist HTTP endpoints.
 */
export function resolveAntigravityTransport(): AntigravityTransport {
  return "acp";
}

export function isAcpApiKey(apiKey: string | undefined): boolean {
  return apiKey === ACP_AUTH_SENTINEL;
}

export function isAcpAutoApproveEnabled(): boolean {
  return (
    truthy(antigravityEnv("ACP_AUTO_APPROVE")) ||
    truthy(antigravityEnv("ACP_DANGEROUSLY_SKIP_PERMISSIONS"))
  );
}

export function isAcpSandboxEnabled(): boolean {
  return truthy(antigravityEnv("ACP_SANDBOX"));
}

export function resolveAcpAddDirs(): string[] {
  const raw = antigravityEnv("ACP_ADD_DIRS")?.trim();
  if (!raw) return [];
  return raw
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
}

export function isValidAcpMode(value: string): value is AcpMode {
  return (ACP_MODES as readonly string[]).includes(value);
}

export function resolveAcpInitialMode(): AcpMode {
  const raw = antigravityEnv("ACP_MODE")?.trim().toLowerCase();
  if (raw && isValidAcpMode(raw)) return raw;
  return "default";
}

export const ACP_WARMUP_MODES = ["adaptive", "always", "off"] as const;
export type AcpWarmupMode = (typeof ACP_WARMUP_MODES)[number];

export function resolveAcpWarmupMode(): AcpWarmupMode {
  const raw = antigravityEnv("ACP_WARMUP")?.trim().toLowerCase();
  if (raw === "adaptive" || raw === "always" || raw === "off") return raw;
  return "adaptive";
}

export function resolveAcpHostIdleMs(): number {
  const raw = antigravityEnv("ACP_HOST_IDLE_MS");
  if (raw === undefined || raw === "") return 60 * 60_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 60 * 60_000;
  if (parsed === 0) return 0;
  return Math.max(1_000, Math.floor(parsed));
}

export function resolveAcpToolParkMs(): number {
  const raw = antigravityEnv("ACP_TOOL_PARK_MS");
  if (raw === undefined || raw === "") return 165_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 165_000;
  if (parsed === 0) return 0;
  return Math.max(50, Math.floor(parsed));
}

export function resolveQuotaWarningPercent(): number {
  const raw = antigravityEnv("QUOTA_WARNING_PERCENT");
  if (raw === undefined || raw === "") return 10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return 10;
  return parsed;
}

export function describeAntigravityTransport(): string {
  const bin = resolveAgyBinary();
  return bin
    ? `acp (strict, bin=${bin})`
    : "acp (strict, agy binary not found — install official `agy` CLI and run `agy login`)";
}
