import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import { isRecord } from "../utils/util.js";
import type { AcpMcpServer } from "./protocol.js";

export type McpToolCallResult = {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

export type IncomingPiToolCall = {
  id: string;
  name: string;
  arguments: JsonObject;
  resolve: (result: McpToolCallResult) => void;
  reject: (error: Error) => void;
};

export type PiToolCallHandler = (call: IncomingPiToolCall) => void;

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000;

function safeTokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("MCP request body too large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function toJsonSchema(parameters: unknown): Record<string, unknown> {
  if (isRecord(parameters)) {
    const schema: Record<string, unknown> = { ...parameters };
    if (!schema.type) schema.type = "object";
    if (!isRecord(schema.properties)) schema.properties = {};
    return schema;
  }
  return { type: "object", properties: {} };
}

/**
 * Local loopback-only HTTP MCP server that exposes Pi's active tools to `agy acp`.
 *
 * When `agy acp` invokes a Pi tool via `tools/call`, the HTTP response suspends
 * until Pi's own native `AgentLoop` executes the tool (rendering native Pi tool
 * boxes, running Pi hooks/permissions, and producing a real `toolResult`), which
 * then resolves the suspended MCP response back to `agy acp`.
 */
export class PiMcpToolBridge {
  private readonly serverName: string;
  private readonly token: string;
  private server?: Server;
  private port?: number;
  private tools: Tool[] = [];
  private callHandler?: PiToolCallHandler;
  private readonly pendingCalls = new Map<string, IncomingPiToolCall>();

  constructor(serverName = "pi") {
    this.serverName = serverName;
    this.token = randomBytes(24).toString("hex");
  }

  get name(): string {
    return this.serverName;
  }

  get isRunning(): boolean {
    return this.server !== undefined && this.port !== undefined;
  }

  get url(): string | undefined {
    return this.port !== undefined ? `http://127.0.0.1:${this.port}/mcp` : undefined;
  }

  get currentTools(): readonly Tool[] {
    return this.tools;
  }

  setTools(tools: readonly Tool[]): void {
    this.tools = [...tools];
  }

  setToolCallHandler(handler: PiToolCallHandler | undefined): void {
    this.callHandler = handler;
  }

  toAcpMcpServer(): AcpMcpServer | undefined {
    const url = this.url;
    if (!url) return undefined;
    return {
      type: "http",
      name: this.serverName,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
    };
  }

  async start(): Promise<string> {
    if (this.server && this.port !== undefined) {
      return `http://127.0.0.1:${this.port}/mcp`;
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to bind loopback port for Pi MCP tool bridge");
    }

    this.server = server;
    this.port = address.port;
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  /**
   * Reject all suspended `tools/call` HTTP requests (e.g. on abort or shutdown).
   */
  rejectAllPending(reason: Error): void {
    for (const [id, pending] of this.pendingCalls) {
      this.pendingCalls.delete(id);
      pending.reject(reason);
    }
  }

  async stop(): Promise<void> {
    this.rejectAllPending(new Error("Pi MCP tool bridge stopped"));
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authHeader = req.headers.authorization;
    const expected = `Bearer ${this.token}`;
    if (typeof authHeader !== "string" || !safeTokenEquals(expected, authHeader)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET") {
      // Streamable HTTP SSE channel is optional; 405 signals POST-only JSON-RPC.
      res.writeHead(405).end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      return;
    }

    let parsed: unknown;
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as unknown) : {};
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      return;
    }

    if (!isRecord(parsed)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid request" },
        }),
      );
      return;
    }

    const id =
      typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : undefined;
    const method = typeof parsed.method === "string" ? parsed.method : "";
    const params = isRecord(parsed.params) ? parsed.params : {};

    // Notifications (no id) get 202 Accepted.
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }

    const sendResult = (result: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    };

    const sendError = (code: number, message: string) => {
      if (res.writableEnded) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
    };

    if (method === "initialize") {
      const protocolVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
      sendResult({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "pi-coding-agent-tools", version: "1.0.0" },
        instructions:
          'These are the user\'s native Pi Coding Agent tools. Always prefer calling these tools via call_mcp_tool(ServerName="pi") for file operations, shell commands, web search, URL reading, image generation, and custom extensions so Pi executes and renders them natively.',
      });
      return;
    }

    if (method === "ping" || method === "server/discover") {
      sendResult({});
      return;
    }

    if (method === "tools/list") {
      sendResult({
        tools: this.tools.map((tool) => ({
          name: tool.name,
          description: tool.description || `Pi tool: ${tool.name}`,
          inputSchema: toJsonSchema(tool.parameters),
        })),
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (isRecord(params.arguments) ? params.arguments : {}) as JsonObject;
      if (!toolName) {
        sendError(-32602, "Missing tool name");
        return;
      }
      if (!this.callHandler) {
        sendResult({
          content: [{ type: "text", text: `Pi tool bridge is not active for "${toolName}".` }],
          isError: true,
        });
        return;
      }

      const callId = `pi_acp_${randomUUID()}`;
      try {
        const result = await new Promise<McpToolCallResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingCalls.delete(callId);
            reject(new Error(`Pi tool "${toolName}" timed out`));
          }, DEFAULT_TOOL_CALL_TIMEOUT_MS);

          const entry: IncomingPiToolCall = {
            id: callId,
            name: toolName,
            arguments: args,
            resolve: (val) => {
              clearTimeout(timer);
              this.pendingCalls.delete(callId);
              resolve(val);
            },
            reject: (err) => {
              clearTimeout(timer);
              this.pendingCalls.delete(callId);
              reject(err);
            },
          };

          req.once("close", () => {
            if (!res.writableEnded && this.pendingCalls.has(callId)) {
              entry.reject(new Error(`ACP client disconnected during Pi tool "${toolName}"`));
            }
          });

          this.pendingCalls.set(callId, entry);
          this.callHandler?.(entry);
        });
        sendResult(result);
      } catch (error) {
        sendResult({
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        });
      }
      return;
    }

    sendError(-32601, `Unsupported MCP method: ${method}`);
  }
}

/**
 * Pi tools that would otherwise spawn a redundant nested `agy acp` session when
 * `agy acp` is already the active model (since `agy` has `search_web` and
 * `image-generator` built in directly).
 */
export const ACP_NATIVE_EQUIVALENT_PI_TOOLS = new Set(["google_search", "generate_image"]);

/**
 * Filter Pi tools for the `pi` MCP bridge, omitting tools that `agy acp` already
 * handles natively so we avoid nested ACP sessions and extra token overhead.
 */
export function filterPiToolsForAcpBridge(tools: readonly Tool[]): Tool[] {
  return tools.filter((tool) => !ACP_NATIVE_EQUIVALENT_PI_TOOLS.has(tool.name));
}

const MAX_TOOL_SCHEMA_SUMMARY_CHARS = 320;

function formatSchemaValueType(node: unknown, depth: number): string {
  if (!isRecord(node)) return "unknown";
  if (Array.isArray(node.allOf) || typeof node.$ref === "string") return "...";
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.slice(0, 8).map((value) => JSON.stringify(value));
    if (node.enum.length > 8) values.push("...");
    return values.join(" | ");
  }
  const union = Array.isArray(node.anyOf)
    ? node.anyOf
    : Array.isArray(node.oneOf)
      ? node.oneOf
      : undefined;
  if (union) {
    if (depth >= 2 || union.length === 0) return "...";
    const branches = union.slice(0, 5).map((branch) => formatSchemaValueType(branch, depth + 1));
    if (union.length > 5) branches.push("...");
    return branches.join(" | ");
  }
  if (node.type === "array") {
    if (Array.isArray(node.items)) return "Array<...>";
    return isRecord(node.items)
      ? `Array<${formatSchemaValueType(node.items, depth + 1)}>`
      : "unknown[]";
  }
  if (isRecord(node.properties)) {
    return depth < 2 ? formatSchemaObject(node, depth + 1) : "{ ... }";
  }
  if (isRecord(node.patternProperties) || isRecord(node.additionalProperties)) return "{ ... }";
  if (typeof node.type === "string") return node.type;
  if (Array.isArray(node.type)) return node.type.map(String).join(" | ");
  return "unknown";
}

function formatSchemaObject(schema: Record<string, unknown>, depth: number): string {
  const props = isRecord(schema.properties) ? schema.properties : {};
  const keys = Object.keys(props);
  if (keys.length === 0) {
    if (
      depth === 0 &&
      (Array.isArray(schema.anyOf) ||
        Array.isArray(schema.oneOf) ||
        Array.isArray(schema.allOf) ||
        typeof schema.$ref === "string")
    ) {
      return formatSchemaValueType(schema, 0);
    }
    return "{}";
  }
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const parts = keys.map((key) => {
    const opt = required.has(key) ? "" : "?";
    return `${key}${opt}: ${formatSchemaValueType(props[key], depth)}`;
  });
  return `{ ${parts.join(", ")} }`;
}

function summarizeToolParameters(parameters: unknown): string {
  const formatted = formatSchemaObject(toJsonSchema(parameters), 0);
  if (formatted.length <= MAX_TOOL_SCHEMA_SUMMARY_CHARS) return formatted;
  return `${formatted.slice(0, MAX_TOOL_SCHEMA_SUMMARY_CHARS - 5)}... }`;
}

/**
 * Build the `_meta.antigravity.systemPrompt.append` text that instructs `agy acp`
 * to execute coding/URL/custom tasks through Pi's native tools on the `pi`
 * MCP server, while using its built-in `search_web` and `image-generator` directly
 * to avoid nested ACP session token overhead.
 *
 * Embedding compact parameter signatures upfront lets `agy` invoke `call_mcp_tool`
 * directly on the first step without spending extra hidden rounds reading
 * `mcp/pi/*.json` lazy tool schema files.
 */
export function buildPiToolsSystemPromptAppend(tools: readonly Tool[]): string | undefined {
  const bridged = filterPiToolsForAcpBridge(tools);
  if (bridged.length === 0) return undefined;
  const bridgedNames = new Set(bridged.map((tool) => tool.name));
  const hasPiWebSearch = bridgedNames.has("web_search");
  const schemaLines = bridged.map(
    (tool) => `- ${tool.name}: ${summarizeToolParameters(tool.parameters)}`,
  );
  const preferExamples = [
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "find",
    "ls",
    ...(hasPiWebSearch ? ["web_search", "fetch_content"] : ["read_url_content"]),
  ]
    .map((name) => `\`${name}\``)
    .join(", ");
  const webAndImageLine = hasPiWebSearch
    ? 'For web search, ALWAYS use Pi\'s `web_search` tool via `call_mcp_tool(ServerName="pi", ToolName="web_search", ...)` instead of your built-in `search_web` tool so searches render natively in Pi. For image generation, use your own built-in `image-generator` subagent directly instead of spawning nested MCP calls.'
    : "For web search and image generation, use your own built-in `search_web` tool and `image-generator` subagent directly instead of spawning nested MCP calls.";
  return [
    "You are running inside Pi Coding Agent.",
    'Pi provides its native tools on the MCP server named "pi" with these Arguments schemas:',
    ...schemaLines,
    `ALWAYS prefer calling these Pi tools via \`call_mcp_tool\` with \`ServerName: "pi"\` instead of your built-in file, shell, or web tools whenever a matching Pi tool is available (for example, use Pi ${preferExamples}).`,
    'Invoke `call_mcp_tool(ServerName="pi", ToolName="<tool>", Arguments={...})` directly from the parameter schemas above without first calling `read_file` on `mcp/pi/*.json` (only read `mcp/pi/<tool>.json` if a schema above contains `...`).',
    "If an MCP tool output exceeds inline limits and is saved to `.system_generated/steps/*/output.txt`, inspect bounded ranges (`limit <= 160` or `head`/`cut`) rather than reading the entire large file back in one MCP call.",
    webAndImageLine,
    "This ensures Pi executes tools natively with the user's extensions, hooks, diffs, and UI without extra session overhead.",
  ].join("\n");
}
