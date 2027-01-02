import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactSecrets } from "../utils/security.ts";
import { isRecord, sanitizeText } from "../utils/util.ts";
import { cleanAgyConversation } from "./catalog.ts";
import { getSharedAcpHost, shutdownAllSharedAcpHosts, type AcpHostListener } from "./host.ts";
import { AcpClient, type AcpClientOptions } from "./process.ts";
import {
  agyBrainRootForHome,
  agySettingsPathForHome,
  snapshotActiveAgyProfile,
  type AgyProfileSnapshot,
} from "./profiles.ts";
import type {
  AcpConfigOption,
  AcpPromptBlock,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionUpdateNotification,
} from "./protocol.ts";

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

const PREFERRED_TASK_MODELS = ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon"] as const;
const MAX_REFERENCE_IMAGES = 16;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][\w-]+$/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

/**
 * Stop any warm helper sessions. With the shared `AcpHost` architecture,
 * helper tasks multiplex onto the workspace's shared host; this tears down
 * any shared hosts cleanly during shutdown.
 */
export async function shutdownScopedAcpHelper(): Promise<void> {
  await shutdownAllSharedAcpHosts();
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

function pickPreferredModel(options: readonly AcpConfigOption[] | undefined): string | undefined {
  const modelOpt = options?.find((o) => o.id === "model" || o.category === "model");
  const values = modelOpt?.options?.map((o) => o.value) ?? [];
  if (values.length === 0) return undefined;
  for (const preferred of PREFERRED_TASK_MODELS) {
    if (values.includes(preferred)) return preferred;
  }
  return undefined;
}

export type AcpTaskOptions = {
  prompt: string;
  promptBlocks?: readonly AcpPromptBlock[];
  systemAppend?: string;
  cwd?: string;
  thinking?: boolean;
  allowedTools: ReadonlySet<string>;
  /**
   * Optional custom predicate for fine-grained permission approval (e.g. restricting
   * `invoke_subagent` specifically to `TypeName === "image-generator"`).
   */
  allowPermission?: (params: AcpRequestPermissionParams) => boolean;
  /** Clean up the ephemeral Antigravity conversation after the task completes (default: true on shared host). */
  cleanupConversation?: boolean;
  /** Optional hook executed before the ephemeral session is cleaned up (e.g. to read brain files). */
  beforeCleanup?: (sessionId: string) => Promise<void> | void;
  profile?: string;
  profileSnapshot?: AgyProfileSnapshot;
  signal?: AbortSignal;
  binary?: string;
  clientOptions?: AcpClientOptions;
  onStatus?: (message: string) => void;
};

export type AcpTaskResult = {
  sessionId: string;
  text: string;
  toolOutputs: string[];
};

function isPermissionAllowed(params: AcpRequestPermissionParams, options: AcpTaskOptions): boolean {
  if (options.allowPermission) {
    return options.allowPermission(params);
  }
  return options.allowedTools.has(normalizeToolName(params));
}

/**
 * Run a scoped, least-privilege ephemeral task on the official `agy acp` server.
 * Only tool permission requests matching `allowedTools` / `allowPermission` are approved.
 *
 * When using the default `agy` binary (no custom `clientOptions`), multiplexes
 * onto the workspace's shared warm `AcpHost` (zero extra 260 MB process, ~20ms
 * session open) and cleans up the ephemeral Antigravity conversation afterward.
 */
export async function runScopedAcpTask(options: AcpTaskOptions): Promise<AcpTaskResult> {
  const cwd = options.cwd || process.cwd();
  if (options.clientOptions) {
    return runIsolatedAcpTask(options, cwd);
  }

  const profileSnap =
    options.profileSnapshot ?? snapshotActiveAgyProfile({ profile: options.profile });
  const host = getSharedAcpHost({ cwd, profile: profileSnap.name, binary: options.binary });
  const backend = await host.get(options.signal);
  const client = backend.client;

  const metaPayload = options.systemAppend
    ? { _meta: { antigravity: { systemPrompt: { append: options.systemAppend } } } }
    : {};

  let sessionId: string | undefined;
  let busy = true;
  const chunks: string[] = [];
  const toolOutputs: string[] = [];
  let onAbort: (() => void) | undefined;

  const listener: AcpHostListener = {
    busy: () => busy,
    onUpdate: (notification: AcpSessionUpdateNotification) => {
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
    },
    onPermission: (params) => {
      if (isPermissionAllowed(params, options)) {
        return pickAllowOption(params);
      }
      return { outcome: { outcome: "cancelled" } };
    },
  };

  try {
    const created = await client.newSession(
      { cwd, mcpServers: [], ...metaPayload },
      options.signal,
    );
    sessionId = created.sessionId;
    backend.listeners.set(sessionId, listener);

    const modelOpt = created.configOptions?.find((o) => o.id === "model" || o.category === "model");
    const preferredModel = pickPreferredModel(created.configOptions);
    if (modelOpt && preferredModel) {
      try {
        await client.setConfigOption(sessionId, modelOpt.id, preferredModel, options.signal);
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

    if (options.signal) {
      const sid = sessionId;
      onAbort = () => {
        client.cancel(sid);
      };
      if (options.signal.aborted) {
        onAbort();
        throw new Error("Antigravity ACP task aborted");
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const promptBlocks: AcpPromptBlock[] = options.promptBlocks?.length
      ? [...options.promptBlocks]
      : [{ type: "text", text: options.prompt }];
    const res = await client.prompt({ sessionId, prompt: promptBlocks }, options.signal);
    if (res.stopReason === "cancelled") {
      throw new Error("Antigravity ACP task cancelled");
    }

    if (options.beforeCleanup) {
      await options.beforeCleanup(sessionId);
    }
    return { sessionId, text: chunks.join("").trim(), toolOutputs };
  } finally {
    busy = false;
    if (options.signal && onAbort) {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (sessionId) {
      backend.listeners.delete(sessionId);
      if (client.isAlive) {
        await client.closeSession(sessionId);
      }
      if (options.cleanupConversation !== false) {
        await cleanAgyConversation(sessionId, {
          binary: options.binary,
          profileSnapshot: profileSnap,
        }).catch(() => {});
      }
    }
    host.touch();
  }
}

async function runIsolatedAcpTask(options: AcpTaskOptions, cwd: string): Promise<AcpTaskResult> {
  const client = new AcpClient({
    binary: options.binary,
    cwd,
    ...options.clientOptions,
  });

  client.setPermissionHandler((params) => {
    if (isPermissionAllowed(params, options)) {
      return pickAllowOption(params);
    }
    return { outcome: { outcome: "cancelled" } };
  });

  const metaPayload = options.systemAppend
    ? { _meta: { antigravity: { systemPrompt: { append: options.systemAppend } } } }
    : {};

  let sessionId: string | undefined;
  try {
    await client.start(options.signal);
    const created = await client.newSession(
      { cwd, mcpServers: [], ...metaPayload },
      options.signal,
    );
    sessionId = created.sessionId;

    const modelOpt = created.configOptions?.find((o) => o.id === "model" || o.category === "model");
    const preferredModel = pickPreferredModel(created.configOptions);
    if (modelOpt && preferredModel) {
      try {
        await client.setConfigOption(sessionId, modelOpt.id, preferredModel, options.signal);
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

    const res = await executePromptOnClient(client, sessionId, options);
    if (options.beforeCleanup) {
      await options.beforeCleanup(sessionId);
    }
    return { sessionId, ...res };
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
): Promise<{ text: string; toolOutputs: string[] }> {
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
    const promptBlocks: AcpPromptBlock[] = options.promptBlocks?.length
      ? [...options.promptBlocks]
      : [{ type: "text", text: options.prompt }];
    const res = await client.prompt({ sessionId, prompt: promptBlocks }, options.signal);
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

function readValidImageFile(file: string): { bytes: Buffer; mimeType: string } | undefined {
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size < 12 || info.size > MAX_IMAGE_BYTES) return undefined;
    const bytes = readFileSync(file);
    const mimeType = detectImageMimeFromBuffer(bytes);
    return mimeType ? { bytes, mimeType } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Primary image discovery: scan `~/.gemini/antigravity-cli/brain/<sessionId>/`
 * top-level entries sorted by newest mtime with magic-byte sniffing. Skipping
 * dot-directories (`.user_uploaded/`, `.system_generated/`) avoids echoing input references.
 */
export function findBrainGeneratedImage(
  sessionDir: string,
): { file: string; bytes: Buffer; mimeType: string } | undefined {
  const resolvedDir = resolve(sessionDir);
  if (!existsSync(resolvedDir)) return undefined;
  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const file = join(resolvedDir, entry.name);
    try {
      const info = statSync(file);
      if (
        info.size >= 12 &&
        info.size <= MAX_IMAGE_BYTES &&
        (IMAGE_EXT_RE.test(entry.name) || readValidImageFile(file) !== undefined)
      ) {
        candidates.push({ file, mtimeMs: info.mtimeMs });
      }
    } catch {
      // Ignore transient entries.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of candidates) {
    const valid = readValidImageFile(candidate.file);
    if (valid) return { file: candidate.file, ...valid };
  }
  return undefined;
}

export function classifyImageFailure(replyText: string): string {
  if (/503|capacity|overloaded|unavailable/i.test(replyText)) {
    return "Antigravity image generation is temporarily at capacity. Try again shortly.";
  }
  if (/quota|rate.?limit|resource.?exhausted/i.test(replyText)) {
    return "Antigravity quota limit reached. Run /antigravity.usage to check reset times.";
  }
  if (/policy|safety|blocked|refus|prohibit|violat/i.test(replyText)) {
    return "Antigravity declined the image request due to content policy.";
  }
  if (/unauthenticated|unauthorized|signed out|login/i.test(replyText)) {
    return "Antigravity CLI is signed out. Run `agy login` or `/antigravity.acp login`.";
  }
  return `Antigravity ACP image generation did not produce a readable image file. Agent reply: ${redactSecrets(replyText || "(empty)")}`;
}

function extractCandidateImagePaths(texts: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const pathPattern =
    /(?:file:\/\/)?((?:\/|[A-Za-z]:[\\/])[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp|gif))/gi;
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

const IMAGE_SYSTEM_APPEND = [
  "You are an image generation helper.",
  'Invoke the built-in image-generator subagent once using invoke_subagent with TypeName "image-generator" to create or edit the requested image using all supplied references.',
  "Wait for image-generator to finish, then reply with only the exact saved image file path or a brief reason if generation failed.",
  "Do not run shell commands, edit files, or invoke any other tool.",
].join(" ");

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
  brainRoot?: string;
  profile?: string;
  signal?: AbortSignal;
  binary?: string;
  clientOptions?: AcpClientOptions;
  onStatus?: (message: string) => void;
}): Promise<AcpImageResult> {
  const promptText = options.prompt.trim();
  if (!promptText) throw new Error("Image prompt is required.");

  const profileSnap = snapshotActiveAgyProfile({ profile: options.profile });
  const targetPath = await resolveSafeOutputPath(options.cwd, options.path);
  const root = await realpath(options.cwd);
  const brainRoot = options.brainRoot ?? agyBrainRootForHome(profileSnap.home);

  const referenceBlocks: AcpPromptBlock[] = [];
  if (options.referenceImages?.length) {
    if (options.referenceImages.length > MAX_REFERENCE_IMAGES) {
      throw new Error(`At most ${MAX_REFERENCE_IMAGES} reference images are allowed.`);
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
      const valid = readValidImageFile(realRef);
      if (!valid) {
        throw new Error(`Reference image is missing, too large, or unsupported format: ${ref}`);
      }
      referenceBlocks.push({
        type: "image",
        mimeType: valid.mimeType,
        data: valid.bytes.toString("base64"),
      });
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
  if (referenceBlocks.length > 0) {
    briefLines.push(
      `Edit or combine using all ${referenceBlocks.length} attached reference image${referenceBlocks.length === 1 ? "" : "s"} via image-generator.`,
    );
  }

  const promptBlocks: AcpPromptBlock[] = [
    ...referenceBlocks,
    { type: "text", text: briefLines.join("\n") },
  ];

  let brainFound: { file: string; bytes: Buffer; mimeType: string } | undefined;
  let brainSessionDir: string | undefined;

  const res = await runScopedAcpTask({
    prompt: briefLines.join("\n"),
    promptBlocks,
    systemAppend: IMAGE_SYSTEM_APPEND,
    cwd: options.cwd,
    thinking: false,
    allowedTools: IMAGE_ALLOWED_TOOLS,
    allowPermission: (params) => {
      const name = normalizeToolName(params);
      if (name === "invoke_subagent") {
        const raw = isRecord(params.toolCall?.rawInput)
          ? params.toolCall.rawInput
          : isRecord(params.toolCall?.args)
            ? params.toolCall.args
            : undefined;
        return !raw?.TypeName || raw.TypeName === "image-generator";
      }
      return IMAGE_ALLOWED_TOOLS.has(name);
    },
    beforeCleanup: (sid) => {
      if (SAFE_SESSION_ID_RE.test(sid)) {
        brainSessionDir = join(brainRoot, sid);
        brainFound = findBrainGeneratedImage(brainSessionDir);
      }
    },
    profileSnapshot: profileSnap,
    signal: options.signal,
    binary: options.binary,
    clientOptions: options.clientOptions,
    onStatus: options.onStatus,
  });

  try {
    if (brainFound) {
      await writeFile(targetPath, brainFound.bytes);
      return {
        savedPath: targetPath,
        mimeType: brainFound.mimeType,
        dataBase64: brainFound.bytes.toString("base64"),
        summaryText: res.text,
      };
    }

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
      throw new Error(classifyImageFailure(res.text));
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
  } finally {
    // Clean up ephemeral brain directory after copying out the generated image.
    if (brainSessionDir && !options.clientOptions && existsSync(brainSessionDir)) {
      await rm(brainSessionDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Read `useG1Credits` from the official `agy` CLI settings file
 * (`$HOME/.gemini/antigravity-cli/settings.json` for the active profile).
 */
export function agySettingsPath(profile?: string): string {
  return agySettingsPathForHome(snapshotActiveAgyProfile({ profile }).home);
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
