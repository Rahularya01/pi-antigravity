import { copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactSecrets } from "../utils/security.js";
import { isRecord, sanitizeText } from "../utils/util.js";
import { AcpClient, type AcpClientOptions } from "./process.js";
import type { AcpRequestPermissionParams, AcpRequestPermissionResult } from "./protocol.js";

export const IMAGE_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const;

export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

const PREFERRED_TASK_MODEL = "gemini-4-hydrogen";
const HELPER_IDLE_TTL_MS = 5 * 60 * 1000;

type WarmHelperState = {
  key: string;
  client: AcpClient;
  sessionId: string;
  configOptions?: Array<{ id: string; category?: string; options?: Array<{ value: string }> }>;
  activeAllowedTools: ReadonlySet<string>;
  idleTimer?: ReturnType<typeof setTimeout>;
  lock: Promise<void>;
};

let warmHelper: WarmHelperState | undefined;

function resetHelperIdleTimer(state: WarmHelperState): void {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    if (warmHelper === state) {
      void shutdownScopedAcpHelper();
    }
  }, HELPER_IDLE_TTL_MS);
  state.idleTimer.unref?.();
}

/**
 * Stop the warm helper `agy acp` session used by `/antigravity.search`,
 * `/antigravity.image`, and non-Antigravity `google_search` / `generate_image` calls.
 */
export async function shutdownScopedAcpHelper(): Promise<void> {
  const current = warmHelper;
  warmHelper = undefined;
  if (!current) return;
  if (current.idleTimer) clearTimeout(current.idleTimer);
  if (current.client.isAlive) {
    await current.client.closeSession(current.sessionId);
  }
  await current.client.stop();
}

function pickAllowOption(params: AcpRequestPermissionParams): AcpRequestPermissionResult {
  const options = params.options ?? [];
  const allow =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => /\ballow\b|\bapprove\b|\byes\b/i.test(o.name));
  return allow
    ? { outcome: { outcome: "selected", optionId: allow.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function normalizeToolName(params: AcpRequestPermissionParams): string {
  return (params.toolCall?.name || params.toolCall?.title || params.toolCall?.kind || "")
    .trim()
    .toLowerCase();
}

export type AcpTaskOptions = {
  prompt: string;
  cwd?: string;
  thinking?: boolean;
  allowedTools: ReadonlySet<string>;
  signal?: AbortSignal;
  binary?: string;
  clientOptions?: AcpClientOptions;
  onStatus?: (message: string) => void;
};

export type AcpTaskResult = {
  text: string;
  toolOutputs: string[];
};

/**
 * Run a scoped, least-privilege task on the official `agy acp` server.
 * Only tool permission requests matching `allowedTools` are approved; all others are denied.
 *
 * When using the default `agy` binary (no custom `clientOptions`), reuses a warm
 * idle-reaped helper session so repeated `/antigravity.search` and `/antigravity.image`
 * calls hit prompt cache instead of paying cold startup + uncached system tokens each time.
 */
export async function runScopedAcpTask(options: AcpTaskOptions): Promise<AcpTaskResult> {
  const cwd = options.cwd || process.cwd();
  if (options.clientOptions) {
    return runIsolatedAcpTask(options, cwd);
  }

  const key = `${options.binary ?? "default"}::${cwd}`;
  const prevLock = warmHelper?.lock ?? Promise.resolve();
  let releaseLock!: () => void;
  const nextLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });

  if (warmHelper) {
    warmHelper.lock = prevLock.then(() => nextLock);
  }

  await prevLock;
  try {
    if (warmHelper && (warmHelper.key !== key || !warmHelper.client.isAlive)) {
      await shutdownScopedAcpHelper();
    }

    if (!warmHelper) {
      const client = new AcpClient({ binary: options.binary, cwd });
      const state: WarmHelperState = {
        key,
        client,
        sessionId: "",
        activeAllowedTools: options.allowedTools,
        lock: nextLock,
      };
      client.setPermissionHandler((params) => {
        const toolName = normalizeToolName(params);
        if (state.activeAllowedTools.has(toolName)) {
          return pickAllowOption(params);
        }
        return { outcome: { outcome: "cancelled" } };
      });
      await client.start(options.signal);
      const created = await client.newSession({ cwd, mcpServers: [] }, options.signal);
      state.sessionId = created.sessionId;
      state.configOptions = created.configOptions;

      const modelOpt = created.configOptions?.find(
        (o) => o.id === "model" || o.category === "model",
      );
      if (modelOpt?.options?.some((o) => o.value === PREFERRED_TASK_MODEL)) {
        try {
          await client.setConfigOption(
            state.sessionId,
            modelOpt.id,
            PREFERRED_TASK_MODEL,
            options.signal,
          );
        } catch {
          // Keep default model if switching fails.
        }
      }
      warmHelper = state;
    }

    const state = warmHelper;
    state.activeAllowedTools = options.allowedTools;
    resetHelperIdleTimer(state);

    const thoughtOpt = state.configOptions?.find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    );
    const targetLevel = options.thinking ? "high" : "low";
    if (thoughtOpt?.options?.some((o) => o.value === targetLevel)) {
      try {
        await state.client.setConfigOption(
          state.sessionId,
          thoughtOpt.id,
          targetLevel,
          options.signal,
        );
      } catch {
        // Keep default thought level.
      }
    }

    return await executePromptOnClient(state.client, state.sessionId, options);
  } catch (error) {
    if (warmHelper && !warmHelper.client.isAlive) {
      await shutdownScopedAcpHelper();
    }
    throw error;
  } finally {
    if (warmHelper) resetHelperIdleTimer(warmHelper);
    releaseLock();
  }
}

async function runIsolatedAcpTask(options: AcpTaskOptions, cwd: string): Promise<AcpTaskResult> {
  const client = new AcpClient({
    binary: options.binary,
    cwd,
    ...options.clientOptions,
  });

  client.setPermissionHandler((params) => {
    const toolName = normalizeToolName(params);
    if (options.allowedTools.has(toolName)) {
      return pickAllowOption(params);
    }
    return { outcome: { outcome: "cancelled" } };
  });

  let sessionId: string | undefined;
  try {
    await client.start(options.signal);
    const created = await client.newSession({ cwd, mcpServers: [] }, options.signal);
    sessionId = created.sessionId;

    const modelOpt = created.configOptions?.find((o) => o.id === "model" || o.category === "model");
    if (modelOpt?.options?.some((o) => o.value === PREFERRED_TASK_MODEL)) {
      try {
        await client.setConfigOption(sessionId, modelOpt.id, PREFERRED_TASK_MODEL, options.signal);
      } catch {
        // Keep default model if switching fails.
      }
    }

    const thoughtOpt = created.configOptions?.find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    );
    const targetLevel = options.thinking ? "high" : "low";
    if (thoughtOpt?.options?.some((o) => o.value === targetLevel)) {
      try {
        await client.setConfigOption(sessionId, thoughtOpt.id, targetLevel, options.signal);
      } catch {
        // Keep default thought level.
      }
    }

    return await executePromptOnClient(client, sessionId, options);
  } finally {
    if (sessionId) {
      await client.closeSession(sessionId);
    }
    await client.stop();
  }
}

async function executePromptOnClient(
  client: AcpClient,
  sessionId: string,
  options: AcpTaskOptions,
): Promise<AcpTaskResult> {
  let onAbort: (() => void) | undefined;
  const chunks: string[] = [];
  const toolOutputs: string[] = [];

  const unsub = client.onSessionUpdate((notification) => {
    if (notification.sessionId !== sessionId) return;
    const update = notification.update;
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      isRecord(update.content) &&
      typeof update.content.text === "string"
    ) {
      chunks.push(sanitizeText(update.content.text));
    } else if (update.sessionUpdate === "tool_call" && typeof update.title === "string") {
      options.onStatus?.(update.title);
    } else if (update.sessionUpdate === "tool_call_update") {
      if (typeof update.rawOutput === "string" && update.rawOutput.trim()) {
        toolOutputs.push(update.rawOutput);
      } else if (isRecord(update.rawOutput)) {
        toolOutputs.push(JSON.stringify(update.rawOutput));
      }
    }
  });

  if (options.signal) {
    onAbort = () => {
      client.cancel(sessionId);
    };
    if (options.signal.aborted) {
      onAbort();
      unsub();
      throw new Error("Antigravity ACP task aborted");
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const res = await client.prompt(
      { sessionId, prompt: [{ type: "text", text: options.prompt }] },
      options.signal,
    );
    if (res.stopReason === "cancelled") {
      throw new Error("Antigravity ACP task cancelled");
    }
    return { text: chunks.join("").trim(), toolOutputs };
  } finally {
    if (options.signal && onAbort) {
      options.signal.removeEventListener("abort", onAbort);
    }
    unsub();
  }
}

export type ParsedSearchArgs = {
  query: string;
  urls: string[];
  thinking: boolean;
};

export function parseSearchCommandArgs(raw: string): ParsedSearchArgs {
  const tokens = raw.trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  const urls: string[] = [];
  const queryParts: string[] = [];
  let thinking = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--thinking" || token === "-t") {
      thinking = true;
      continue;
    }
    if (token === "--url" || token === "-u") {
      const next = tokens[++i];
      if (next) urls.push(next.replace(/^['"]|['"]$/g, ""));
      continue;
    }
    queryParts.push(token.replace(/^['"]|['"]$/g, ""));
  }

  return { query: queryParts.join(" ").trim(), urls, thinking };
}

const SEARCH_ALLOWED_TOOLS = new Set(["search_web"]);

export async function executeAcpSearch(options: {
  query: string;
  instruction?: string;
  urls?: string[];
  thinking?: boolean;
  cwd?: string;
  signal?: AbortSignal;
  binary?: string;
  clientOptions?: AcpClientOptions;
  onStatus?: (message: string) => void;
}): Promise<string> {
  const query = options.query.trim();
  if (!query) throw new Error("Search query is required.");

  const promptLines = [
    "Use your `search_web` tool to research the following query and return a compact, accurate evidence brief with Markdown source links.",
    "Do not edit files or run shell commands.",
    "",
    `Query: ${query}`,
  ];
  if (options.instruction?.trim()) {
    promptLines.push(`Directive: ${options.instruction.trim()}`);
  }
  if (options.urls && options.urls.length > 0) {
    promptLines.push(`Relevant URLs / domains to focus on: ${options.urls.join(", ")}`);
  }

  const res = await runScopedAcpTask({
    prompt: promptLines.join("\n"),
    cwd: options.cwd,
    thinking: options.thinking,
    allowedTools: SEARCH_ALLOWED_TOOLS,
    signal: options.signal,
    binary: options.binary,
    clientOptions: options.clientOptions,
    onStatus: options.onStatus,
  });

  if (!res.text) {
    throw new Error("Antigravity ACP search returned an empty response.");
  }
  return res.text;
}

export type ParsedImageArgs = {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  path?: string;
};

export function parseImageCommandArgs(raw: string): ParsedImageArgs {
  const tokens = raw.trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  const promptParts: string[] = [];
  let aspectRatio: ImageAspectRatio | undefined;
  let path: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--ratio" || token === "--aspect-ratio" || token === "-r") {
      const next = tokens[++i]?.replace(/^['"]|['"]$/g, "");
      if (next && (IMAGE_ASPECT_RATIOS as readonly string[]).includes(next)) {
        aspectRatio = next as ImageAspectRatio;
      }
      continue;
    }
    if (token === "--path" || token === "-o") {
      const next = tokens[++i]?.replace(/^['"]|['"]$/g, "");
      if (next) path = next;
      continue;
    }
    if (token === "--model" || token === "-m") {
      // Accepted for backward CLI compatibility; `agy` manages image model routing.
      i++;
      continue;
    }
    promptParts.push(token.replace(/^['"]|['"]$/g, ""));
  }

  return { prompt: promptParts.join(" ").trim(), aspectRatio, path };
}

async function resolveSafeOutputPath(cwd: string, requestedPath?: string): Promise<string> {
  const root = await realpath(cwd);
  const defaultFile = join(".pi", "generated-images", `antigravity-${Date.now()}.png`);
  const relInput = requestedPath?.trim() || defaultFile;

  if (isAbsolute(relInput)) {
    throw new Error("Output image path must be project-relative and inside the working directory.");
  }

  const candidate = resolve(root, relInput);
  const rel = relative(root, candidate);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Output image path must stay inside the working directory.");
  }

  // If the target already exists and is a directory, place a generated filename inside it.
  let finalPath = candidate;
  if (existsSync(candidate)) {
    const info = await stat(candidate);
    if (info.isDirectory()) {
      finalPath = join(candidate, `antigravity-${Date.now()}.png`);
    }
  } else if (!extname(candidate)) {
    finalPath = join(candidate, `antigravity-${Date.now()}.png`);
  }

  const parentDir = dirname(finalPath);
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  const parentRel = relative(root, realParent);
  if (parentRel === ".." || parentRel.startsWith(`..${sep}`) || isAbsolute(parentRel)) {
    throw new Error("Output image directory symlink escapes the working directory.");
  }
  return finalPath;
}

export function detectImageMimeFromBuffer(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("ascii"))) {
    return "image/gif";
  }
  return undefined;
}

function extractCandidateImagePaths(texts: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const pathPattern = /(?:file:\/\/)?(\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp|gif))/gi;
  for (const text of texts) {
    for (const match of text.matchAll(pathPattern)) {
      const candidate = match[1];
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        found.push(candidate);
      }
    }
  }
  return found;
}

const IMAGE_ALLOWED_TOOLS = new Set([
  "invoke_subagent",
  "generate_image",
  "send_message",
  "read_file",
]);

export type AcpImageResult = {
  savedPath: string;
  mimeType: string;
  dataBase64: string;
  summaryText: string;
};

export async function generateAcpImage(options: {
  prompt: string;
  cwd: string;
  aspectRatio?: ImageAspectRatio;
  path?: string;
  referenceImages?: string[];
  signal?: AbortSignal;
  binary?: string;
  clientOptions?: AcpClientOptions;
  onStatus?: (message: string) => void;
}): Promise<AcpImageResult> {
  const promptText = options.prompt.trim();
  if (!promptText) throw new Error("Image prompt is required.");

  const targetPath = await resolveSafeOutputPath(options.cwd, options.path);
  const root = await realpath(options.cwd);

  const resolvedRefs: string[] = [];
  if (options.referenceImages?.length) {
    if (options.referenceImages.length > 4) {
      throw new Error("At most 4 reference images are allowed.");
    }
    for (const ref of options.referenceImages) {
      if (isAbsolute(ref)) {
        throw new Error(
          "Reference image paths must be project-relative and inside the working directory.",
        );
      }
      const realRef = await realpath(resolve(root, ref));
      const rel = relative(root, realRef);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(
          "Reference image paths must be project-relative and inside the working directory.",
        );
      }
      resolvedRefs.push(realRef);
    }
  }

  const briefLines = [
    "Use your `image-generator` subagent to generate the requested image.",
    "Do not run shell commands or modify project source files.",
    "Reply with the exact absolute path of the generated image file.",
    "",
    `Prompt: ${promptText}`,
  ];
  if (options.aspectRatio) {
    briefLines.push(`Aspect ratio: ${options.aspectRatio}`);
  }
  if (resolvedRefs.length > 0) {
    briefLines.push(`Reference image files to use: ${resolvedRefs.join(", ")}`);
  }

  const res = await runScopedAcpTask({
    prompt: briefLines.join("\n"),
    cwd: options.cwd,
    thinking: false,
    allowedTools: IMAGE_ALLOWED_TOOLS,
    signal: options.signal,
    binary: options.binary,
    clientOptions: options.clientOptions,
    onStatus: options.onStatus,
  });

  const candidates = extractCandidateImagePaths([res.text, ...res.toolOutputs]);
  let sourcePath: string | undefined;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      sourcePath = candidate;
      break;
    }
  }

  if (!sourcePath && existsSync(targetPath)) {
    sourcePath = targetPath;
  }

  if (!sourcePath) {
    throw new Error(
      `Antigravity ACP image generation did not produce a readable image file. Agent reply: ${redactSecrets(res.text || "(empty)")}`,
    );
  }

  const bytes = await readFile(sourcePath);
  const mimeType = detectImageMimeFromBuffer(bytes);
  if (!mimeType) {
    throw new Error(`Generated file is not a supported image format: ${sourcePath}`);
  }

  if (sourcePath !== targetPath) {
    await copyFile(sourcePath, targetPath);
  }

  return {
    savedPath: targetPath,
    mimeType,
    dataBase64: bytes.toString("base64"),
    summaryText: res.text,
  };
}

/**
 * Read `useG1Credits` from the official `agy` CLI settings file
 * (`~/.gemini/antigravity-cli/settings.json`).
 */
export function agySettingsPath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

export function getAgyCreditsStatus(settingsPath = agySettingsPath()): {
  enabled: boolean;
  configured: boolean;
  settingsPath: string;
} {
  if (!existsSync(settingsPath)) {
    return { enabled: false, configured: false, settingsPath };
  }
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.useG1Credits === "boolean") {
      return { enabled: parsed.useG1Credits, configured: true, settingsPath };
    }
  } catch {
    // Ignore malformed settings file.
  }
  return { enabled: false, configured: false, settingsPath };
}

export async function setAgyCreditsEnabled(
  enabled: boolean,
  settingsPath = agySettingsPath(),
): Promise<void> {
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
      if (isRecord(parsed)) existing = { ...parsed };
    } catch {
      throw new Error(`Cannot update ${settingsPath}: file does not contain valid JSON.`);
    }
  } else {
    mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
  }
  existing.useG1Credits = enabled;
  await writeFile(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
}

export function setAgyCreditsEnabledSync(enabled: boolean, settingsPath = agySettingsPath()): void {
  let existing: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
    if (isRecord(parsed)) existing = { ...parsed };
  } else {
    mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
  }
  existing.useG1Credits = enabled;
  writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
}
