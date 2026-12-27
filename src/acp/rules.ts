import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { antigravityEnv, sanitizeText } from "../utils/util.ts";

export type ForwardPiRulesMode = "off" | "global" | "system";

const MAX_FORWARDED_RULES_CHARS = 32_000;
const PROJECT_RULE_FILENAMES = ["AGENTS.md", "GEMINI.md"] as const;

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function defaultGlobalAgentsPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (agentDir) return join(agentDir, "AGENTS.md");
  return join(homedir(), ".pi", "agent", "AGENTS.md");
}

/**
 * Determine whether Pi global rules / custom systemPrompt sections should be
 * forwarded to `agy acp` via `_meta.antigravity.systemPrompt.append`.
 *
 * - Unset / `0` / `false` / `off`: disabled (default, keeps prompt cache & token budget lean)
 * - `1` / `true` / `on` / `global`: forward global `~/.pi/agent/AGENTS.md` only when present in Pi's `context.systemPrompt`
 * - `system` / `all`: forward Pi's `context.systemPrompt` minus project `AGENTS.md`/`GEMINI.md` files that `agy acp` auto-discovers
 */
export function resolveForwardPiRulesMode(): ForwardPiRulesMode {
  const raw = antigravityEnv("FORWARD_PI_RULES")?.trim().toLowerCase();
  if (!raw || ["0", "false", "no", "off"].includes(raw)) return "off";
  if (["system", "all"].includes(raw)) return "system";
  if (["1", "true", "yes", "on", "global"].includes(raw)) return "global";
  return "off";
}

function safeReadUtf8(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8");
    const normalized = normalizeText(raw);
    return normalized.length > 0 ? normalized : undefined;
  } catch {
    return undefined;
  }
}

function collectProjectRuleContents(cwd: string | undefined): string[] {
  if (!cwd) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  let current = resolve(cwd);

  while (true) {
    for (const filename of PROJECT_RULE_FILENAMES) {
      const candidate = join(current, filename);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const content = safeReadUtf8(candidate);
      if (content) results.push(content);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return results;
}

function stripDuplicateBlocks(systemPrompt: string, projectBlocks: readonly string[]): string {
  let result = systemPrompt;
  // Remove longer blocks first so nested substrings don't leave partial fragments.
  const sorted = [...projectBlocks].sort((a, b) => b.length - a.length);
  for (const block of sorted) {
    if (block.length === 0) continue;
    if (result.includes(block)) {
      result = result.replaceAll(block, "");
    }
  }
  return result.replace(/\n{3,}/g, "\n\n").trim();
}

function clampRulesText(text: string): string {
  if (text.length <= MAX_FORWARDED_RULES_CHARS) return text;
  const suffix = "\n\n[Truncated by pi-antigravity]";
  return `${text.slice(0, MAX_FORWARDED_RULES_CHARS - suffix.length).trimEnd()}${suffix}`;
}

/**
 * Build an optional rules section for `_meta.antigravity.systemPrompt.append`
 * while avoiding duplication with project-level `AGENTS.md`/`GEMINI.md` files
 * and respecting isolated subagent prompts whose `systemPrompt` omits global rules.
 */
export function buildPiRulesSystemPromptAppend(options: {
  systemPrompt?: string;
  cwd?: string;
  globalRulesPath?: string;
  mode?: ForwardPiRulesMode;
}): string | undefined {
  const mode = options.mode ?? resolveForwardPiRulesMode();
  if (mode === "off") return undefined;

  const normalizedSystem = options.systemPrompt ? normalizeText(options.systemPrompt) : "";
  if (!normalizedSystem) return undefined;

  if (mode === "global") {
    const globalPath = options.globalRulesPath || defaultGlobalAgentsPath();
    const globalRules = safeReadUtf8(globalPath);
    if (!globalRules) return undefined;
    // Only forward global rules when Pi itself included them in this session's prompt,
    // so isolated workers (e.g. pi-subagents) keep their scoped context.
    if (!normalizedSystem.includes(globalRules)) return undefined;
    const sanitized = clampRulesText(sanitizeText(globalRules));
    return ["<pi_global_rules>", sanitized, "</pi_global_rules>"].join("\n");
  }

  const projectBlocks = collectProjectRuleContents(options.cwd);
  const deduplicated = stripDuplicateBlocks(normalizedSystem, projectBlocks);
  if (!deduplicated) return undefined;
  const sanitized = clampRulesText(sanitizeText(deduplicated));
  return ["<pi_system_prompt>", sanitized, "</pi_system_prompt>"].join("\n");
}

/**
 * Compute a compact deterministic signature for forwarded rules so ACP sessions
 * with different rule sets never reuse each other's session state.
 */
export function computeRulesSignature(rulesAppend: string | undefined): string {
  if (!rulesAppend) return "";
  return createHash("sha256").update(rulesAppend).digest("hex").slice(0, 16);
}
