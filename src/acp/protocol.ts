import type { Readable, Writable } from "node:stream";
import { isRecord } from "../utils/util.ts";

export type JsonRpcId = number | string;

export type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcError };

export type AcpInitializeParams = {
  protocolVersion: number;
  clientCapabilities: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean };
    terminal?: boolean;
  };
  clientInfo: {
    name: string;
    version: string;
  };
};

export type AcpInitializeResult = {
  protocolVersion: number;
  agentInfo?: {
    name?: string;
    version?: string;
  };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    mcpCapabilities?: {
      http?: boolean;
      sse?: boolean;
    };
    sessionCapabilities?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  authMethods?: Array<{
    id: string;
    name?: string;
    description?: string;
  }>;
};

export type AcpModelInfo = {
  modelId: string;
  name: string;
  description?: string;
};

export type AcpModeInfo = {
  id: string;
  name: string;
  description?: string;
};

export type AcpConfigOptionValue = {
  value: string;
  name: string;
  description?: string;
};

export type AcpConfigOption = {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
};

export type AcpMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      type: "http";
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

export type AcpSessionNewParams = {
  cwd: string;
  mcpServers: AcpMcpServer[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionNewResult = {
  sessionId: string;
  models?: {
    availableModels?: AcpModelInfo[];
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: AcpModeInfo[];
  };
  configOptions?: AcpConfigOption[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionLoadParams = {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServer[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionLoadResult = {
  sessionId?: string;
  models?: AcpSessionNewResult["models"];
  modes?: AcpSessionNewResult["modes"];
  configOptions?: AcpConfigOption[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionResumeParams = {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServer[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionForkParams = {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServer[];
  _meta?: Record<string, unknown>;
};

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

export type AcpPromptParams = {
  sessionId: string;
  prompt: AcpPromptBlock[];
};

export type AcpPromptUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
};

export type AcpPromptResult = {
  stopReason?: string;
  usage?: AcpPromptUsage;
};

export type AcpToolLocation = {
  path?: string;
  line?: number;
};

export type AcpSessionUpdate =
  | {
      sessionUpdate: "agent_thought_chunk";
      content?: { type?: string; text?: string };
      messageId?: string;
    }
  | {
      sessionUpdate: "agent_message_chunk";
      content?: { type?: string; text?: string };
      messageId?: string;
    }
  | {
      sessionUpdate: "tool_call";
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      locations?: AcpToolLocation[];
    }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
      rawOutput?: unknown;
      locations?: AcpToolLocation[];
    }
  | {
      sessionUpdate: "plan";
      entries?: Array<{ content: string; status?: string; priority?: string }>;
    }
  | {
      sessionUpdate: "usage_update";
      used?: number;
      size?: number;
      _meta?: {
        antigravity?: {
          turnUsage?: AcpPromptUsage;
        };
        [key: string]: unknown;
      };
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions?: AcpConfigOption[];
    }
  | {
      sessionUpdate: "current_mode_update";
      currentModeId?: string;
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string;
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export type AcpSessionUpdateNotification = {
  sessionId: string;
  update: AcpSessionUpdate;
};

export type AcpPermissionOption = {
  optionId: string;
  name: string;
  kind?: string;
};

export type AcpRequestPermissionParams = {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    kind?: string;
    args?: unknown;
    rawInput?: unknown;
    locations?: AcpToolLocation[];
  };
  options?: AcpPermissionOption[];
};

export type AcpRequestPermissionResult = {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
};

export type AcpNotificationHandler = (params: unknown) => void;
export type AcpRequestHandler = (params: unknown) => unknown;

/**
 * Minimal newline-delimited JSON-RPC 2.0 connection over arbitrary Node streams.
 */
export class AcpRpcConnection {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly notificationHandlers = new Map<string, Set<AcpNotificationHandler>>();
  private readonly requestHandlers = new Map<string, AcpRequestHandler>();
  private readonly onMalformedLine?: (line: string) => void;
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private closeError?: Error;

  private readonly handleData = (chunk: Buffer | string): void => {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.trim()) {
        this.processLine(line);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
  };

  private readonly handleEnd = (): void => {
    this.close(new Error("ACP stdio stream closed"));
  };

  private readonly handleError = (err: Error): void => {
    this.close(err);
  };

  constructor(
    input: Readable,
    output: Writable,
    options?: { onMalformedLine?: (line: string) => void },
  ) {
    this.input = input;
    this.output = output;
    this.onMalformedLine = options?.onMalformedLine;

    this.input.on("data", this.handleData);
    this.input.on("end", this.handleEnd);
    this.input.on("close", this.handleEnd);
    this.input.on("error", this.handleError);
    this.output.on("error", this.handleError);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onNotification(method: string, handler: AcpNotificationHandler): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.notificationHandlers.delete(method);
    };
  }

  onRequest(method: string, handler: AcpRequestHandler): () => void {
    this.requestHandlers.set(method, handler);
    return () => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method);
      }
    };
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const message: JsonRpcNotification =
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.writeMessage(message);
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("ACP connection is closed"));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new Error(`ACP request "${method}" aborted`));
    }

    const id = this.nextId++;
    const message: JsonRpcRequest =
      params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        signal: options?.signal,
      };

      if (options?.timeoutMs && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.deletePending(id);
          reject(new Error(`ACP request "${method}" timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }

      if (options?.signal) {
        entry.onAbort = () => {
          this.deletePending(id);
          reject(new Error(`ACP request "${method}" aborted`));
        };
        options.signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      this.pending.set(id, entry);

      try {
        this.writeMessage(message);
      } catch (error) {
        this.deletePending(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = reason ?? new Error("ACP connection closed");

    this.input.off("data", this.handleData);
    this.input.off("end", this.handleEnd);
    this.input.off("close", this.handleEnd);
    this.input.off("error", this.handleError);
    this.output.off("error", this.handleError);

    for (const [id, entry] of this.pending) {
      this.cleanupPending(entry);
      this.pending.delete(id);
      entry.reject(this.closeError);
    }
  }

  private writeMessage(message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    if (this.closed || this.output.destroyed || !this.output.writable) {
      throw this.closeError ?? new Error("ACP output stream is not writable");
    }
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private deletePending(id: JsonRpcId): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    this.cleanupPending(entry);
    return entry;
  }

  private cleanupPending(entry: PendingRequest): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
  }

  private processLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      this.onMalformedLine?.(line);
      return;
    }
    if (!isRecord(parsed)) {
      this.onMalformedLine?.(line);
      return;
    }

    const hasId = typeof parsed.id === "number" || typeof parsed.id === "string";
    const hasMethod = typeof parsed.method === "string";

    // Server-to-client request
    if (hasId && hasMethod) {
      void this.handleIncomingRequest(
        parsed.id as JsonRpcId,
        parsed.method as string,
        parsed.params,
      );
      return;
    }

    // Response to our outgoing request
    if (hasId && ("result" in parsed || "error" in parsed)) {
      const entry = this.deletePending(parsed.id as JsonRpcId);
      if (!entry) return;
      if (isRecord(parsed.error)) {
        const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
        const message =
          typeof parsed.error.message === "string" ? parsed.error.message : "ACP RPC error";
        entry.reject(new AcpRpcError(code, message, parsed.error.data));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    // Server-to-client notification
    if (hasMethod) {
      const handlers = this.notificationHandlers.get(parsed.method as string);
      if (handlers) {
        for (const handler of handlers) {
          try {
            handler(parsed.params);
          } catch {
            // Isolate listener failures from the transport loop.
          }
        }
      }
    }
  }

  private async handleIncomingRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      if (!this.closed) {
        try {
          this.writeMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not implemented: ${method}` },
          });
        } catch {
          // Stream closed while replying.
        }
      }
      return;
    }
    try {
      const result = await handler(params);
      if (!this.closed) {
        this.writeMessage({ jsonrpc: "2.0", id, result: result ?? null });
      }
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof AcpRpcError ? error.code : -32000;
        try {
          this.writeMessage({
            jsonrpc: "2.0",
            id,
            error: { code, message },
          });
        } catch {
          // Stream closed while replying.
        }
      }
    }
  }
}
