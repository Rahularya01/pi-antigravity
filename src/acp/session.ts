import type { Tool } from "@earendil-works/pi-ai";
import type { RegisteredMcpServer } from "@earendil-works/pi-coding-agent";
import { getAntigravityRequestModelId } from "../models/models.js";
import { isRecord } from "../utils/util.js";
import {
  PiMcpToolBridge,
  buildPiToolsSystemPromptAppend,
  filterPiToolsForAcpBridge,
  type IncomingPiToolCall,
} from "./mcp-bridge.js";
import { AcpClient, type AcpClientOptions, type AcpSessionUpdateHandler } from "./process.js";
import type {
  AcpConfigOption,
  AcpMcpServer,
  AcpModelInfo,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionUpdateNotification,
} from "./protocol.js";
import { isAcpAutoApproveEnabled, resolveAcpInitialMode, type AcpMode } from "./transport.js";
import { AcpUiBridge } from "./ui.js";

export type AcpAvailableCommand = {
  name: string;
  description?: string;
};

export type AcpSessionSnapshot = {
  alive: boolean;
  binaryPath?: string;
  agentVersion?: string;
  sessionId?: string;
  cwd?: string;
  mode: AcpMode;
  autoApprove: boolean;
  modelId?: string;
  thoughtLevel?: string;
  tierName?: string;
  availableModels: AcpModelInfo[];
  availableCommands: AcpAvailableCommand[];
  piToolsBridged: number;
};

/**
 * In-flight ACP `session/prompt` turn that may span multiple Pi `streamSimple`
 * invocations as `agy acp` calls Pi tools via the local `pi` MCP bridge.
 */
export type ActiveAcpTurnController = {
  sessionId: string;
  suspendedCalls: Map<string, IncomingPiToolCall>;
  cancel: (reason?: string) => void;
  attachSink: (sink: ActiveAcpTurnSink) => void;
  detachSink: () => void;
};

export type ActiveAcpTurnSink = {
  onThinking: (delta: string) => void;
  onText: (delta: string) => void;
  onToolBatch: (calls: IncomingPiToolCall[]) => void;
  onPromptDone: (result: {
    stopReason?: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      cachedReadTokens?: number;
      cachedWriteTokens?: number;
      thoughtTokens?: number;
      totalTokens?: number;
    };
  }) => void;
  onPromptError: (error: Error, aborted: boolean) => void;
};

/**
 * Convert Pi registered MCP servers to the ACP `mcpServers` schema supported by `agy acp`.
 */
export function convertPiMcpServersToAcp(
  servers: readonly RegisteredMcpServer[] | undefined,
): AcpMcpServer[] {
  if (!servers || servers.length === 0) return [];
  const result: AcpMcpServer[] = [];
  for (const server of servers) {
    const name = server.name;
    const cfg: unknown = server.config;
    if (!isRecord(cfg)) continue;
    if (typeof cfg.command === "string" && cfg.command.trim()) {
      const args = Array.isArray(cfg.args)
        ? cfg.args.filter((a): a is string => typeof a === "string")
        : [];
      const envObj = isRecord(cfg.env) ? cfg.env : {};
      const env = Object.entries(envObj)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([k, v]) => ({ name: k, value: v }));
      result.push({ name, command: cfg.command, args, env });
      continue;
    }
    if (typeof cfg.url === "string" && /^https?:\/\//i.test(cfg.url)) {
      const headerObj = isRecord(cfg.headers) ? cfg.headers : {};
      const headers = Object.entries(headerObj)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([k, v]) => ({ name: k, value: v }));
      result.push({ type: "http", name, url: cfg.url, headers });
    }
  }
  return result;
}

function mapThinkingLevelToAcp(
  level: string | undefined,
  availableValues: readonly string[],
): string | undefined {
  if (!level || availableValues.length === 0) return undefined;
  const normalized = level.toLowerCase();
  if (availableValues.includes(normalized)) return normalized;
  const fallbackOrder: Record<string, string[]> = {
    off: ["low", "minimal", "medium"],
    minimal: ["low", "medium"],
    low: ["low", "medium"],
    medium: ["medium", "low", "high"],
    high: ["high", "medium", "xhigh"],
    xhigh: ["xhigh", "high", "medium"],
    max: ["xhigh", "high", "medium"],
  };
  const candidates = fallbackOrder[normalized] ?? [];
  return candidates.find((c) => availableValues.includes(c));
}

function stripThinkingSuffix(modelId: string): string {
  return modelId.replace(/-(?:extra-low|extra-high|xhigh|thinking|minimal|medium|high|low)$/, "");
}

function extractTierName(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const agy = meta.antigravity;
  if (!isRecord(agy)) return undefined;
  const tier = agy.tier;
  if (!isRecord(tier)) return undefined;
  return typeof tier.name === "string" ? tier.name : undefined;
}

function pickAllowPermission(params: AcpRequestPermissionParams): AcpRequestPermissionResult {
  const options = params.options ?? [];
  const allow =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => /\ballow\b|\bapprove\b|\byes\b/i.test(o.name));
  return allow
    ? { outcome: { outcome: "selected", optionId: allow.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/**
 * Check if an ACP tool call is an internal Pi MCP bridge step:
 * 1) `call_mcp_tool` targeting our local `pi` MCP server (Pi itself handles permissions), or
 * 2) `read_file` reading `agy`'s generated schema JSON under `.../mcp/pi/...`.
 */
export function isInternalPiMcpToolCall(
  toolCall:
    | {
        name?: string;
        title?: string;
        args?: unknown;
        rawInput?: unknown;
        locations?: Array<{ path?: string }>;
      }
    | undefined,
  bridgeServerName: string,
): boolean {
  if (!toolCall) return false;
  const name = (toolCall.name || "").toLowerCase();
  const input = isRecord(toolCall.args)
    ? toolCall.args
    : isRecord(toolCall.rawInput)
      ? toolCall.rawInput
      : undefined;

  if (name === "call_mcp_tool") {
    const serverName =
      typeof input?.ServerName === "string"
        ? input.ServerName
        : typeof input?.serverName === "string"
          ? input.serverName
          : undefined;
    if (serverName === bridgeServerName) return true;
  }

  if (name === "read_file") {
    const filePath =
      typeof input?.Path === "string"
        ? input.Path
        : typeof input?.path === "string"
          ? input.path
          : toolCall.locations?.[0]?.path;
    if (filePath && new RegExp(`[/\\\\]mcp[/\\\\]${bridgeServerName}[/\\\\]`, "i").test(filePath)) {
      return true;
    }
  }

  return false;
}

/**
 * Coordinates the persistent `agy acp` process, local Pi MCP tool bridge,
 * ACP session state, model/thinking/mode synchronization, and Pi UI callbacks.
 */
export class AcpSessionManager {
  readonly ui = new AcpUiBridge();
  readonly mcpBridge = new PiMcpToolBridge("pi");
  private readonly clientFactory: (options: AcpClientOptions) => AcpClient;
  private readonly clientOptions: AcpClientOptions;
  private readonly enablePiToolsBridge: boolean;
  private client?: AcpClient;
  private shutdownGeneration = 0;
  private sessionId?: string;
  private sessionCwd?: string;
  private bridgedToolsSignature = "";
  private mode: AcpMode;
  private autoApprove: boolean;
  private availableModels: AcpModelInfo[] = [];
  private availableCommands: AcpAvailableCommand[] = [];
  private configOptions: AcpConfigOption[] = [];
  private currentModelId?: string;
  private currentThoughtLevel?: string;
  private tierName?: string;
  private syncedUserTurns = 0;
  private activeTurnAbortSignal?: AbortSignal;
  private activeTurn?: ActiveAcpTurnController;
  private unsubscribeUpdates?: () => void;
  private readonly externalUpdateListeners = new Set<AcpSessionUpdateHandler>();
  private getMcpServersFn?: () => readonly RegisteredMcpServer[];
  private onSessionIdChanged?: (sessionId: string, cwd: string) => void;

  constructor(options?: {
    clientOptions?: AcpClientOptions;
    clientFactory?: (options: AcpClientOptions) => AcpClient;
    mode?: AcpMode;
    autoApprove?: boolean;
    enablePiToolsBridge?: boolean;
  }) {
    this.clientOptions = options?.clientOptions ?? {};
    this.clientFactory = options?.clientFactory ?? ((opts) => new AcpClient(opts));
    this.mode = options?.mode ?? resolveAcpInitialMode();
    this.autoApprove = options?.autoApprove ?? isAcpAutoApproveEnabled();
    this.enablePiToolsBridge = options?.enablePiToolsBridge ?? true;
  }

  setMcpServersProvider(fn: () => readonly RegisteredMcpServer[]): void {
    this.getMcpServersFn = fn;
  }

  setSessionPersistenceCallback(cb: (sessionId: string, cwd: string) => void): void {
    this.onSessionIdChanged = cb;
  }

  setActiveTurnSignal(signal: AbortSignal | undefined): void {
    this.activeTurnAbortSignal = signal;
  }

  getActiveTurn(): ActiveAcpTurnController | undefined {
    return this.activeTurn;
  }

  setActiveTurn(turn: ActiveAcpTurnController | undefined): void {
    this.activeTurn = turn;
  }

  cancelActiveTurn(reason?: string): void {
    const turn = this.activeTurn;
    if (turn) {
      // The provider installs the bridge handler together with the active turn, so the
      // handler present here belongs to `turn`. Clear it before releasing ownership:
      // the turn's own cleanup is ownership-guarded and skips it once activeTurn is unset.
      this.mcpBridge.setToolCallHandler(undefined);
      this.activeTurn = undefined;
      turn.cancel(reason);
    }
    this.mcpBridge.rejectAllPending(new Error(reason || "Antigravity ACP turn cancelled"));
  }

  get isAutoApprove(): boolean {
    return this.autoApprove;
  }

  setAutoApprove(enabled: boolean): void {
    this.autoApprove = enabled;
    this.updateStatusBadge();
  }

  get currentMode(): AcpMode {
    return this.mode;
  }

  get syncedTurnCount(): number {
    return this.syncedUserTurns;
  }

  markTurnSynced(userTurnCount: number): void {
    this.syncedUserTurns = userTurnCount;
  }

  getSnapshot(): AcpSessionSnapshot {
    return {
      alive: this.client?.isAlive ?? false,
      binaryPath: this.client?.binaryPath,
      agentVersion: this.client?.agentInfo?.version,
      sessionId: this.sessionId,
      cwd: this.sessionCwd,
      mode: this.mode,
      autoApprove: this.autoApprove,
      modelId: this.currentModelId,
      thoughtLevel: this.currentThoughtLevel,
      tierName: this.tierName,
      availableModels: [...this.availableModels],
      availableCommands: [...this.availableCommands],
      piToolsBridged: this.mcpBridge.currentTools.length,
    };
  }

  onSessionUpdate(handler: AcpSessionUpdateHandler): () => void {
    this.externalUpdateListeners.add(handler);
    return () => {
      this.externalUpdateListeners.delete(handler);
    };
  }

  async ensureSession(options: {
    cwd?: string;
    resumeSessionId?: string;
    piTools?: readonly Tool[];
    signal?: AbortSignal;
    reset?: boolean;
  }): Promise<{ client: AcpClient; sessionId: string; isFresh: boolean }> {
    const expectedGen = this.shutdownGeneration;
    if (options.reset) {
      await this.resetSession();
      this.assertShutdownGeneration(expectedGen);
    }

    const cwd = options.cwd || this.ui.context?.cwd || process.cwd();
    const piTools = this.enablePiToolsBridge
      ? filterPiToolsForAcpBridge(options.piTools ?? [])
      : [];
    const toolsSignature = piTools
      .map((t) => t.name)
      .sort()
      .join(",");

    if (piTools.length > 0) {
      this.mcpBridge.setTools(piTools);
      await this.mcpBridge.start();
      if (this.shutdownGeneration !== expectedGen && !this.client) {
        await this.mcpBridge.stop();
      }
      this.assertShutdownGeneration(expectedGen);
    }

    const client = await this.ensureClient(cwd, expectedGen, options.signal);
    this.assertShutdownGeneration(expectedGen);

    // If a session was opened before Pi tools were available and tools are now present,
    // start a fresh session so `agy acp` discovers the `pi` MCP server.
    if (
      this.sessionId &&
      this.sessionCwd === cwd &&
      (this.bridgedToolsSignature === toolsSignature || piTools.length === 0)
    ) {
      if (!options.resumeSessionId || options.resumeSessionId === this.sessionId) {
        return { client, sessionId: this.sessionId, isFresh: false };
      }
    }

    const mcpServers = convertPiMcpServersToAcp(this.getMcpServersFn?.());
    if (piTools.length > 0) {
      const piServer = this.mcpBridge.toAcpMcpServer();
      if (piServer) {
        mcpServers.unshift(piServer);
      }
    }

    // Try resuming an existing persisted ACP session when requested.
    if (options.resumeSessionId) {
      try {
        const loaded = await client.loadSession(
          { sessionId: options.resumeSessionId, cwd, mcpServers },
          options.signal,
        );
        this.assertShutdownGeneration(expectedGen);
        this.sessionId = loaded.sessionId || options.resumeSessionId;
        this.sessionCwd = cwd;
        this.bridgedToolsSignature = toolsSignature;
        this.ingestSessionMeta(loaded.models?.availableModels, loaded.configOptions, loaded._meta);
        if (loaded.modes?.currentModeId) {
          this.absorbServerMode(loaded.modes.currentModeId);
        }
        await this.applyModeToSession(client, this.sessionId, this.mode, options.signal);
        this.assertShutdownGeneration(expectedGen);
        this.updateStatusBadge();
        return { client, sessionId: this.sessionId, isFresh: false };
      } catch {
        this.assertShutdownGeneration(expectedGen);
        // Fall through and create a fresh session.
      }
    }

    const systemAppend = buildPiToolsSystemPromptAppend(piTools);
    const created = await client
      .newSession(
        {
          cwd,
          mcpServers,
          ...(systemAppend
            ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } }
            : {}),
        },
        options.signal,
      )
      .catch((error: unknown) => {
        this.assertShutdownGeneration(expectedGen);
        throw error;
      });
    this.assertShutdownGeneration(expectedGen);
    this.sessionId = created.sessionId;
    this.sessionCwd = cwd;
    this.bridgedToolsSignature = toolsSignature;
    this.syncedUserTurns = 0;
    this.ingestSessionMeta(created.models?.availableModels, created.configOptions, created._meta);
    await this.applyModeToSession(client, this.sessionId, this.mode, options.signal);
    this.assertShutdownGeneration(expectedGen);
    this.onSessionIdChanged?.(this.sessionId, cwd);
    this.updateStatusBadge();
    return { client, sessionId: this.sessionId, isFresh: true };
  }

  async syncModelAndThinking(options: {
    modelId: string;
    thinkingLevel?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    if (!this.client?.isAlive || !this.sessionId) {
      return options.modelId;
    }

    const modelOption = this.configOptions.find(
      (opt) => opt.id === "model" || opt.category === "model",
    );
    const thoughtOption = this.configOptions.find(
      (opt) => opt.id === "thought_level" || opt.category === "thought_level",
    );

    const baseId = stripThinkingSuffix(options.modelId);
    const modelChoices = (modelOption?.options ?? []).map((o) => o.value);

    // Prefer ACP's structured `model` + `thought_level` config options when available.
    if (modelOption && modelChoices.length > 0) {
      const targetModelValue = modelChoices.includes(options.modelId)
        ? options.modelId
        : modelChoices.includes(baseId)
          ? baseId
          : undefined;

      if (targetModelValue && targetModelValue !== this.currentModelId) {
        const res = await this.client.setConfigOption(
          this.sessionId,
          modelOption.id,
          targetModelValue,
          options.signal,
        );
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
        this.currentModelId = targetModelValue;
      }

      const refreshedThought = this.configOptions.find(
        (opt) => opt.id === "thought_level" || opt.category === "thought_level",
      );
      const thoughtValues = (refreshedThought?.options ?? thoughtOption?.options ?? []).map(
        (o) => o.value,
      );
      const mappedThought = mapThinkingLevelToAcp(options.thinkingLevel, thoughtValues);
      if (refreshedThought && mappedThought && mappedThought !== this.currentThoughtLevel) {
        const res = await this.client.setConfigOption(
          this.sessionId,
          refreshedThought.id,
          mappedThought,
          options.signal,
        );
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
        this.currentThoughtLevel = mappedThought;
      }

      return this.currentThoughtLevel
        ? `${this.currentModelId ?? targetModelValue ?? options.modelId} (${this.currentThoughtLevel})`
        : (this.currentModelId ?? targetModelValue ?? options.modelId);
    }

    // Fallback to `session/set_model` with the runtime variant ID.
    let targetRuntime = options.modelId;
    if (options.thinkingLevel) {
      try {
        targetRuntime = getAntigravityRequestModelId(options.modelId, options.thinkingLevel);
      } catch {
        targetRuntime = options.modelId;
      }
    }
    const availableIds = new Set(this.availableModels.map((m) => m.modelId));
    if (availableIds.size > 0 && !availableIds.has(targetRuntime)) {
      const matched = this.availableModels.find(
        (m) => m.modelId === options.modelId || m.modelId.startsWith(`${baseId}-`),
      );
      if (matched) targetRuntime = matched.modelId;
    }

    if (targetRuntime !== this.currentModelId) {
      try {
        await this.client.setModel(this.sessionId, targetRuntime, options.signal);
        this.currentModelId = targetRuntime;
      } catch {
        // Ignore if the server already has the requested model or rejects unknown aliases.
      }
    }
    return this.currentModelId ?? targetRuntime;
  }

  async setMode(mode: AcpMode, signal?: AbortSignal): Promise<void> {
    this.mode = mode;
    if (this.client?.isAlive && this.sessionId) {
      await this.applyModeToSession(this.client, this.sessionId, mode, signal);
    }
    this.updateStatusBadge();
  }

  async resetSession(): Promise<void> {
    this.cancelActiveTurn("Antigravity ACP session reset");
    const oldSessionId = this.sessionId;
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.bridgedToolsSignature = "";
    this.syncedUserTurns = 0;
    this.currentModelId = undefined;
    this.currentThoughtLevel = undefined;
    if (oldSessionId && this.client?.isAlive) {
      await this.client.closeSession(oldSessionId);
    }
    this.updateStatusBadge();
  }

  async shutdown(): Promise<void> {
    this.shutdownGeneration++;
    this.cancelActiveTurn("Antigravity ACP shutdown");
    this.ui.clearTurn();
    this.ui.setStatus(undefined);
    const oldSessionId = this.sessionId;
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.bridgedToolsSignature = "";
    this.syncedUserTurns = 0;
    this.currentModelId = undefined;
    this.currentThoughtLevel = undefined;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = undefined;
    const client = this.client;
    this.client = undefined;
    try {
      if (client) {
        if (oldSessionId && client.isAlive) {
          await client.closeSession(oldSessionId);
        }
        if ((await client.stop()) === "unconfirmed") {
          const message = "Antigravity ACP child process did not confirm exit after SIGKILL";
          const context = this.ui.context;
          if (context?.hasUI) {
            context.ui.notify(message, "warning");
          } else {
            console.error(message);
          }
        }
      }
    } finally {
      await this.mcpBridge.stop();
    }
  }

  private assertShutdownGeneration(expectedGen: number): void {
    if (this.shutdownGeneration !== expectedGen) {
      throw new Error("Antigravity ACP request aborted: shutdown");
    }
  }

  private async ensureClient(
    cwd: string,
    expectedGen: number,
    signal?: AbortSignal,
  ): Promise<AcpClient> {
    this.assertShutdownGeneration(expectedGen);
    if (this.client?.isAlive) {
      return this.client;
    }
    this.unsubscribeUpdates?.();
    this.sessionId = undefined;
    this.syncedUserTurns = 0;

    const client = this.clientFactory({
      ...this.clientOptions,
      cwd,
      dangerouslySkipPermissions: this.clientOptions.dangerouslySkipPermissions ?? this.autoApprove,
      onExit: (info) => {
        if (this.client === client) {
          this.cancelActiveTurn("Antigravity ACP process exited");
          this.sessionId = undefined;
          this.syncedUserTurns = 0;
          this.updateStatusBadge();
        }
        this.clientOptions.onExit?.(info);
      },
    });

    client.setPermissionHandler(async (params) => {
      if (isInternalPiMcpToolCall(params.toolCall, this.mcpBridge.name)) {
        return pickAllowPermission(params);
      }
      return this.ui.requestPermission(params, {
        autoApprove: this.autoApprove,
        signal: this.activeTurnAbortSignal,
      });
    });

    this.unsubscribeUpdates = client.onSessionUpdate((notification) => {
      this.handleNotification(notification);
    });

    this.client = client;
    try {
      await client.start(signal);
    } finally {
      if (this.shutdownGeneration !== expectedGen) {
        await client.stop().catch(() => {});
        this.assertShutdownGeneration(expectedGen);
      }
    }
    this.updateStatusBadge();
    return client;
  }

  private handleNotification(notification: AcpSessionUpdateNotification): void {
    const update = notification.update;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.ingestConfigOptions(update.configOptions as AcpConfigOption[]);
    } else if (
      update.sessionUpdate === "current_mode_update" &&
      typeof update.currentModeId === "string"
    ) {
      this.absorbServerMode(update.currentModeId);
      this.updateStatusBadge();
    } else if (
      update.sessionUpdate === "available_commands_update" &&
      Array.isArray(update.availableCommands)
    ) {
      this.availableCommands = update.availableCommands
        .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.name === "string")
        .map((c) => ({
          name: c.name as string,
          description: typeof c.description === "string" ? c.description : undefined,
        }));
    }

    for (const listener of this.externalUpdateListeners) {
      listener(notification);
    }
  }

  private ingestSessionMeta(
    availableModels?: AcpModelInfo[],
    configOptions?: AcpConfigOption[],
    meta?: Record<string, unknown>,
  ): void {
    if (availableModels && availableModels.length > 0) {
      this.availableModels = availableModels;
    }
    if (configOptions) {
      this.ingestConfigOptions(configOptions);
    }
    const tier = extractTierName(meta);
    if (tier) this.tierName = tier;
  }

  private ingestConfigOptions(options: AcpConfigOption[]): void {
    this.configOptions = options;
    const modelOpt = options.find((o) => o.id === "model" || o.category === "model");
    if (modelOpt?.currentValue) this.currentModelId = modelOpt.currentValue;
    const thoughtOpt = options.find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    );
    if (thoughtOpt?.currentValue) this.currentThoughtLevel = thoughtOpt.currentValue;
    const modeOpt = options.find((o) => o.id === "mode" || o.category === "mode");
    if (modeOpt?.currentValue) this.absorbServerMode(modeOpt.currentValue);
  }

  private absorbServerMode(modeId: string): void {
    if (
      modeId === "default" ||
      modeId === "accept-edits" ||
      modeId === "auto" ||
      modeId === "plan"
    ) {
      this.mode = modeId;
    }
  }

  private async applyModeToSession(
    client: AcpClient,
    sessionId: string,
    mode: AcpMode,
    signal?: AbortSignal,
  ): Promise<void> {
    const modeOpt = this.configOptions.find((o) => o.id === "mode" || o.category === "mode");
    if (modeOpt && modeOpt.currentValue === mode) return;
    try {
      if (modeOpt) {
        const res = await client.setConfigOption(sessionId, modeOpt.id, mode, signal);
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
      } else if (mode !== "default") {
        await client.setMode(sessionId, mode, signal);
      }
    } catch {
      // Best-effort; some servers/versions may not expose all modes.
    }
  }

  private updateStatusBadge(): void {
    if (!this.client?.isAlive) {
      this.ui.setStatus(undefined);
      return;
    }
    const suffix = this.autoApprove
      ? ":auto-approve"
      : this.mode !== "default"
        ? `:${this.mode}`
        : "";
    this.ui.setStatus(`agy-acp${suffix}`);
  }
}
