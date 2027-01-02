import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { redactSecrets } from "../utils/security.ts";
import { antigravityEnv, isRecord } from "../utils/util.ts";
import { resolveAgyBinary } from "./transport.ts";

export const DEFAULT_AGY_PROFILE = "default";
export const AGY_PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export type AgyProfileSnapshot = {
  readonly name: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
};

export function isValidAgyProfileName(name: string): boolean {
  return AGY_PROFILE_NAME_RE.test(name);
}

/**
 * Isolated multi-account profiles (`~/.agy-profiles/<name>`) override `HOME`
 * on `agy` child processes. On Linux `agy` stores credentials, settings,
 * conversations, and brain folders under `$HOME/.gemini/antigravity-cli/`.
 */
export function supportsMultiAccountProfiles(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "linux";
}

export function agyProfilesRoot(baseHome = homedir()): string {
  return join(baseHome, ".agy-profiles");
}

export function resolveAgyProfileHome(
  profile: string,
  options?: { baseHome?: string; platform?: NodeJS.Platform },
): string {
  const baseHome = options?.baseHome ?? homedir();
  const normalized = profile.trim() || DEFAULT_AGY_PROFILE;
  if (!isValidAgyProfileName(normalized)) {
    throw new Error(
      `Invalid Antigravity profile "${normalized}". Use 1-64 letters, numbers, underscores, or hyphens.`,
    );
  }
  if (normalized === DEFAULT_AGY_PROFILE) return baseHome;
  if (!supportsMultiAccountProfiles(options?.platform)) {
    throw new Error(
      "Multiple Antigravity CLI profiles via ~/.agy-profiles/ are currently supported on Linux only.",
    );
  }
  return join(agyProfilesRoot(baseHome), normalized);
}

export function buildAgyProfileEnv(
  profileHome: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  baseHome = homedir(),
): NodeJS.ProcessEnv {
  if (profileHome === baseHome) return baseEnv;
  return { ...baseEnv, HOME: profileHome };
}

export function agyBrainRootForHome(profileHome: string): string {
  return join(profileHome, ".gemini", "antigravity-cli", "brain");
}

export function agySettingsPathForHome(profileHome: string): string {
  return join(profileHome, ".gemini", "antigravity-cli", "settings.json");
}

/**
 * Scope an account hash by profile so two different profiles never share cached
 * session links even if `agy login --status` omits or repeats an email address.
 */
export function computeScopedAccountHash(
  profile: string,
  emailHash: string | undefined,
): string | undefined {
  if (profile === DEFAULT_AGY_PROFILE) return emailHash;
  return createHash("sha256")
    .update(JSON.stringify([profile, emailHash ?? null]))
    .digest("hex");
}

export function piProfileStatePath(baseHome = homedir()): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(baseHome, ".pi", "agent");
  return join(agentDir, "antigravity-profile.json");
}

export function loadSavedAgyProfile(statePath = piProfileStatePath()): string {
  if (!existsSync(statePath)) return DEFAULT_AGY_PROFILE;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.profile === "string") {
      const name = parsed.profile.trim();
      if (isValidAgyProfileName(name)) {
        if (name === DEFAULT_AGY_PROFILE || supportsMultiAccountProfiles()) {
          return name;
        }
      }
    }
  } catch {
    // Ignore malformed state file and fall back to default profile.
  }
  return DEFAULT_AGY_PROFILE;
}

export function saveActiveAgyProfile(profile: string, statePath = piProfileStatePath()): void {
  if (!isValidAgyProfileName(profile)) {
    throw new Error(`Invalid Antigravity profile "${profile}".`);
  }
  const dir = join(statePath, "..");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(statePath, `${JSON.stringify({ profile }, null, 2)}\n`, { mode: 0o600 });
}

let runtimeActiveProfile: string | undefined;

/**
 * Resolve the active Antigravity profile name:
 * 1. Explicit runtime selection (`setActiveAgyProfile`),
 * 2. `ANTIGRAVITY_ACP_PROFILE` env var,
 * 3. Persisted `~/.pi/agent/antigravity-profile.json`,
 * 4. `"default"`.
 */
export function getActiveAgyProfile(options?: {
  statePath?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options?.platform ?? process.platform;
  if (runtimeActiveProfile) {
    return runtimeActiveProfile === DEFAULT_AGY_PROFILE || supportsMultiAccountProfiles(platform)
      ? runtimeActiveProfile
      : DEFAULT_AGY_PROFILE;
  }
  const fromEnv = antigravityEnv("ACP_PROFILE")?.trim();
  if (fromEnv && isValidAgyProfileName(fromEnv)) {
    if (fromEnv === DEFAULT_AGY_PROFILE || supportsMultiAccountProfiles(platform)) {
      return fromEnv;
    }
  }
  return loadSavedAgyProfile(options?.statePath);
}

export function setActiveAgyProfile(
  profile: string,
  options?: { persist?: boolean; statePath?: string; platform?: NodeJS.Platform },
): AgyProfileSnapshot {
  const normalized = profile.trim() || DEFAULT_AGY_PROFILE;
  const home = resolveAgyProfileHome(normalized, { platform: options?.platform });
  runtimeActiveProfile = normalized;
  if (options?.persist !== false) {
    saveActiveAgyProfile(normalized, options?.statePath);
  }
  return {
    name: normalized,
    home,
    env: buildAgyProfileEnv(home),
  };
}

export function resetActiveAgyProfileForTests(): void {
  runtimeActiveProfile = undefined;
}

export function snapshotActiveAgyProfile(options?: {
  profile?: string;
  baseHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
  statePath?: string;
  platform?: NodeJS.Platform;
}): AgyProfileSnapshot {
  const name = options?.profile ?? getActiveAgyProfile(options);
  const baseHome = options?.baseHome ?? homedir();
  const home = resolveAgyProfileHome(name, { baseHome, platform: options?.platform });
  return {
    name,
    home,
    env: buildAgyProfileEnv(home, options?.baseEnv ?? process.env, baseHome),
  };
}

/**
 * List available Antigravity CLI profiles (`default` plus directories under `~/.agy-profiles/`).
 * Shared seamlessly with `opencode-antigravity-agent`.
 */
export function listAgyProfiles(options?: {
  baseHome?: string;
  platform?: NodeJS.Platform;
}): Array<{ name: string; home: string }> {
  const baseHome = options?.baseHome ?? homedir();
  const profiles: Array<{ name: string; home: string }> = [
    { name: DEFAULT_AGY_PROFILE, home: baseHome },
  ];
  if (!supportsMultiAccountProfiles(options?.platform)) return profiles;
  const root = agyProfilesRoot(baseHome);
  if (!existsSync(root)) return profiles;
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    const names = entries
      .filter((entry) => {
        if (!isValidAgyProfileName(entry.name) || entry.name === DEFAULT_AGY_PROFILE) return false;
        if (entry.isDirectory()) return true;
        try {
          return statSync(join(root, entry.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      profiles.push({ name, home: join(root, name) });
    }
  } catch {
    // Ignore unreadable profiles directory.
  }
  return profiles;
}

export type ProfileLoginResult = {
  readonly profile: string;
  readonly home: string;
  readonly url?: string;
};

/**
 * Run official `agy login` inside an isolated `~/.agy-profiles/<name>` directory
 * (or `default` home). The official `agy` CLI owns PKCE, the loopback callback,
 * and token storage; Pi only sets `HOME` and surfaces the Google sign-in URL.
 * Cleans up newly created profile directories if sign-in fails or is cancelled.
 */
export async function loginAgyProfile(options?: {
  profile?: string;
  binary?: string;
  baseHome?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** When true, sets PATH=/dev/null so `agy` prints the URL without spawning xdg-open itself. */
  suppressBrowserLaunch?: boolean;
  onAuthUrl?: (url: string) => void;
  onProgress?: (message: string) => void;
}): Promise<ProfileLoginResult> {
  const binary = options?.binary ?? resolveAgyBinary();
  if (!binary) {
    throw new Error(
      "Official `agy` CLI not found on PATH. Install Antigravity CLI (`agy`) before signing in.",
    );
  }
  const baseHome = options?.baseHome ?? homedir();
  const platform = options?.platform ?? process.platform;
  const requested = options?.profile?.trim();

  let profile: string;
  let home: string;
  let createdDir = false;

  if (requested === DEFAULT_AGY_PROFILE) {
    profile = DEFAULT_AGY_PROFILE;
    home = baseHome;
  } else {
    if (!supportsMultiAccountProfiles(platform)) {
      throw new Error(
        "Creating isolated Antigravity CLI profiles is currently supported on Linux only. Use `default` or run `agy login` directly.",
      );
    }
    const root = agyProfilesRoot(baseHome);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (requested) {
      if (!isValidAgyProfileName(requested)) {
        throw new Error(
          `Invalid profile name "${requested}". Use 1-64 letters, numbers, underscores, or hyphens.`,
        );
      }
      profile = requested;
      home = join(root, requested);
      if (!existsSync(home)) {
        await mkdir(home, { recursive: true, mode: 0o700 });
        createdDir = true;
      }
    } else {
      home = await mkdtemp(join(root, "google-"));
      profile = basename(home);
      createdDir = true;
    }
  }

  const timeoutMs = options?.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  combined.throwIfAborted();

  options?.onProgress?.(`Launching official \`agy login\` for profile "${profile}"…`);

  let capturedUrl: string | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(home === baseHome ? {} : { HOME: home }),
        ...(options?.suppressBrowserLaunch ? { PATH: "/dev/null" } : {}),
      };
      const child = spawn(binary, ["login"], {
        cwd: home,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      const cleanup = () => {
        combined.removeEventListener("abort", onAbort);
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        finish(
          new Error(
            deadline.aborted && !options?.signal?.aborted
              ? "Antigravity sign-in timed out after 5 minutes."
              : "Antigravity sign-in cancelled.",
          ),
        );
      };
      combined.addEventListener("abort", onAbort, { once: true });

      const scanForUrl = (text: string) => {
        if (capturedUrl) return;
        const match = text.match(/(https:\/\/accounts\.google\.com\/\S+)/);
        if (match?.[1]) {
          capturedUrl = match[1];
          options?.onAuthUrl?.(capturedUrl);
        }
      };

      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdoutBuf = (stdoutBuf + chunk).slice(-32_768);
        scanForUrl(stdoutBuf);
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-32_768);
        scanForUrl(stderrBuf);
      });
      child.once("error", (err) => {
        finish(new Error(`Failed to launch \`agy login\`: ${redactSecrets(err.message)}`));
      });
      child.once("close", (code) => {
        if (code === 0) {
          finish();
        } else {
          const detail = redactSecrets((stderrBuf || stdoutBuf).trim());
          finish(
            new Error(
              `Antigravity sign-in failed (exit code ${code ?? "unknown"})${detail ? `: ${detail}` : ""}. Try \`HOME="${home}" agy login\` in a terminal.`,
            ),
          );
        }
      });
    });

    return { profile, home, url: capturedUrl };
  } catch (error) {
    if (createdDir) {
      await rm(home, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

/**
 * Remove an isolated `~/.agy-profiles/<name>` directory (refuses `"default"`).
 * Best-effort calls `agy logout` first before deleting the directory.
 */
export async function removeAgyProfile(
  profile: string,
  options?: { binary?: string; baseHome?: string; platform?: NodeJS.Platform },
): Promise<void> {
  const normalized = profile.trim();
  if (!normalized || normalized === DEFAULT_AGY_PROFILE) {
    throw new Error('Cannot remove the "default" Antigravity profile. Run `agy logout` instead.');
  }
  const baseHome = options?.baseHome ?? homedir();
  const home = resolveAgyProfileHome(normalized, { baseHome, platform: options?.platform });
  if (!existsSync(home)) {
    throw new Error(`Antigravity profile "${normalized}" does not exist.`);
  }
  const binary = options?.binary ?? resolveAgyBinary();
  if (binary) {
    await new Promise<void>((resolve) => {
      const child = spawn(binary, ["logout"], {
        cwd: home,
        env: buildAgyProfileEnv(home, process.env, baseHome),
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 5_000);
      timer.unref?.();
      child.once("error", () => {
        clearTimeout(timer);
        resolve();
      });
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await rm(home, { recursive: true, force: true });
}
