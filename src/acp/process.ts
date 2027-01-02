import { spawn, type ChildProcess } from "node:child_process";
import { redactSecrets } from "../utils/security.ts";
import { isRecord } from "../utils/util.ts";
import {
  AcpRpcConnection,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpPromptParams,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionForkParams,
  type AcpSessionLoadParams,
  type AcpSessionLoadResult,
  type AcpSessionNewParams,
  type AcpSessionNewResult,
  type AcpSessionResumeParams,
  type AcpSessionUpdateNotification,
} from "./protocol.ts";
import { isAcpSandboxEnabled, resolveAcpAddDirs, resolveAgyBinary } from "./transport.ts";

const DEFAULT_CLIENT_NAME = "pi-antigravity";
const DEFAULT_CLIENT_VERSION = "0.20.0";
const INITIALIZE_TIMEOUT_MS = 20_000;
const CONTROL_TIMEOUT_MS = 20_000;
const STDIN_CLOSE_GRACE_MS = 1_500;
const STOP_GRACE_MS = 1_500;
const SIGKILL_GRACE_MS = 2_000;
const MAX_STDERR_LINES = 40;

type AcpStopResult = "exited" | "not-running" | "unconfirmed";

export type AcpClientOptions = {
  binary?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  addDirs?: string[];
  clientVersion?: string;
  onStderr?: (line: string) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
};

export type AcpPermissionHandler = (
  params: AcpRequestPermissionParams,
) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult;

export type AcpSessionUpdateHandler = (notification: AcpSessionUpdateNotification) => void;

/**
 * Manages an `agy acp --stdio` child process and typed ACP JSON-RPC calls.
 */
export class AcpClient {
  private readonly options: AcpClientOptions;
  private child?: ChildProcess;
  private rpc?: AcpRpcConnection;
  private initResult?: AcpInitializeResult;
  private readonly stderrLines: string[] = [];
  private readonly updateListeners = new Set<AcpSessionUpdateHandler>();
  private permissionHandler?: AcpPermissionHandler;
  private startPromise?: Promise<AcpInitializeResult>;
  private stopPromise?: Promise<AcpStopResult>;
  private resolvedBin?: string;

  constructor(options: AcpClientOptions = {}) {
    this.options = options;
  }

  get isAlive(): boolean {
    return (
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.rpc !== undefined &&
      !this.rpc.isClosed
    );
  }

  get binaryPath(): string | undefined {
    return this.resolvedBin;
  }

  get agentInfo(): AcpInitializeResult["agentInfo"] {
    return this.initResult?.agentInfo;
  }

  get agentCapabilities(): AcpInitializeResult["agentCapabilities"] {
    return this.initResult?.agentCapabilities;
  }

  get supportsSessionResume(): boolean {
    const caps = this.initResult?.agentCapabilities?.sessionCapabilities;
    return isRecord(caps) && Boolean(caps.resume);
  }

  get supportsSessionFork(): boolean {
    const caps = this.initResult?.agentCapabilities?.sessionCapabilities;
    return isRecord(caps) && Boolean(caps.fork);
  }

  get stderrTail(): string {
    return this.stderrLines.join("\n");
  }

  setPermissionHandler(handler: AcpPermissionHandler | undefined): void {
    this.permissionHandler = handler;
  }

  onSessionUpdate(handler: AcpSessionUpdateHandler): () => void {
    this.updateListeners.add(handler);
    return () => {
      this.updateListeners.delete(handler);
    };
  }

  async start(signal?: AbortSignal): Promise<AcpInitializeResult> {
    if (this.isAlive && this.initResult) {
      return this.initResult;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnAndInitialize(signal).finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  async newSession(
    params: AcpSessionNewParams,
    signal?: AbortSignal,
  ): Promise<AcpSessionNewResult> {
    const rpc = this.requireRpc();
    return rpc.request<AcpSessionNewResult>("session/new", params, {
      signal,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
  }

  async loadSession(
    params: AcpSessionLoadParams,
    signal?: AbortSignal,
  ): Promise<AcpSessionLoadResult> {
    const rpc = this.requireRpc();
    return rpc.request<AcpSessionLoadResult>("session/load", params, {
      signal,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
  }

  async resumeSession(
    params: AcpSessionResumeParams,
    signal?: AbortSignal,
  ): Promise<AcpSessionLoadResult> {
    const rpc = this.requireRpc();
    return rpc.request<AcpSessionLoadResult>("session/resume", params, {
      signal,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
  }

  async forkSession(
    params: AcpSessionForkParams,
    signal?: AbortSignal,
  ): Promise<AcpSessionNewResult> {
    const rpc = this.requireRpc();
    return rpc.request<AcpSessionNewResult>("session/fork", params, {
      signal,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<{ configOptions?: AcpConfigOption[] }> {
    const rpc = this.requireRpc();
    return rpc.request<{ configOptions?: AcpConfigOption[] }>(
      "session/set_config_option",
      { sessionId, configId, value },
      { signal, timeoutMs: CONTROL_TIMEOUT_MS },
    );
  }

  async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
    const rpc = this.requireRpc();
    await rpc.request(
      "session/set_mode",
      { sessionId, modeId },
      { signal, timeoutMs: CONTROL_TIMEOUT_MS },
    );
  }

  async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    const rpc = this.requireRpc();
    await rpc.request(
      "session/set_model",
      { sessionId, modelId },
      { signal, timeoutMs: CONTROL_TIMEOUT_MS },
    );
  }

  async prompt(params: AcpPromptParams, signal?: AbortSignal): Promise<AcpPromptResult> {
    const rpc = this.requireRpc();
    return rpc.request<AcpPromptResult>("session/prompt", params, { signal });
  }

  cancel(sessionId: string): void {
    if (!this.rpc || this.rpc.isClosed) return;
    this.rpc.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.rpc || this.rpc.isClosed) return;
    try {
      await this.rpc.request("session/close", { sessionId }, { timeoutMs: 3_000 });
    } catch {
      // Best-effort close; older or exiting servers may ignore or reject.
    }
  }

  stop(): Promise<AcpStopResult> {
    if (this.stopPromise) return this.stopPromise;

    const child = this.child;
    const rpc = this.rpc;
    this.child = undefined;
    this.rpc = undefined;
    this.initResult = undefined;

    this.stopPromise = new Promise<AcpStopResult>((resolve) => {
      rpc?.close(new Error("ACP client stopped"));

      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolve("not-running");
        return;
      }

      let settled = false;
      let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let sigkillDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (result: AcpStopResult) => {
        if (settled) return;
        settled = true;
        if (sigtermTimer) clearTimeout(sigtermTimer);
        if (killTimer) clearTimeout(killTimer);
        if (sigkillDeadlineTimer) clearTimeout(sigkillDeadlineTimer);
        child.off("exit", onExit);
        child.off("close", onExit);
        resolve(result);
      };
      const onExit = () => done("exited");
      child.once("exit", onExit);
      child.once("close", onExit);

      const escalateToSigterm = () => {
        killTimer = setTimeout(() => {
          sigkillDeadlineTimer = setTimeout(() => done("unconfirmed"), SIGKILL_GRACE_MS);
          try {
            child.kill("SIGKILL");
          } catch {
            done("exited");
          }
        }, STOP_GRACE_MS);
        try {
          child.kill("SIGTERM");
        } catch {
          // Still wait for exit or escalation if graceful termination fails.
        }
      };

      // Close stdin first so `agy acp` can flush and persist conversations cleanly before SIGTERM.
      if (child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.end();
        } catch {
          // Fall through to SIGTERM escalation.
        }
        sigtermTimer = setTimeout(escalateToSigterm, STDIN_CLOSE_GRACE_MS);
      } else {
        escalateToSigterm();
      }
    })
      .catch(() => "unconfirmed" as const)
      .finally(() => {
        this.stopPromise = undefined;
      });
    return this.stopPromise;
  }

  private requireRpc(): AcpRpcConnection {
    if (!this.rpc || !this.isAlive) {
      throw new Error("Antigravity ACP server is not running");
    }
    return this.rpc;
  }

  private async spawnAndInitialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    const binary = this.options.binary ?? resolveAgyBinary();
    if (!binary) {
      throw new Error(
        "Official `agy` CLI not found on PATH. Install Antigravity CLI (`agy`) and run `agy login`, or set ANTIGRAVITY_ACP_BIN.",
      );
    }
    this.resolvedBin = binary;

    const args = this.options.args ? [...this.options.args] : ["acp", "--stdio"];
    if (!this.options.args) {
      if (this.options.sandbox ?? isAcpSandboxEnabled()) {
        args.push("--sandbox");
      }
      if (this.options.dangerouslySkipPermissions) {
        args.push("--dangerously-skip-permissions");
      }
      for (const dir of this.options.addDirs ?? resolveAcpAddDirs()) {
        args.push("--add-dir", dir);
      }
    }

    const child = spawn(binary, args, {
      cwd: this.options.cwd || process.cwd(),
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill("SIGKILL");
      throw new Error("Failed to open stdio pipes for Antigravity ACP server");
    }

    this.child = child;
    this.stderrLines.length = 0;

    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = stderrBuf.indexOf("\n");
      while (nl !== -1) {
        const line = redactSecrets(stderrBuf.slice(0, nl).replace(/\r$/, ""));
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.trim()) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > MAX_STDERR_LINES) {
            this.stderrLines.shift();
          }
          this.options.onStderr?.(line);
        }
        nl = stderrBuf.indexOf("\n");
      }
    });

    const rpc = new AcpRpcConnection(child.stdout, child.stdin, {
      onMalformedLine: (line) => {
        const sanitized = redactSecrets(line);
        this.stderrLines.push(`[stdout-non-json] ${sanitized}`);
        if (this.stderrLines.length > MAX_STDERR_LINES) {
          this.stderrLines.shift();
        }
      },
    });
    this.rpc = rpc;

    rpc.onNotification("session/update", (params) => {
      if (!isRecord(params) || typeof params.sessionId !== "string" || !isRecord(params.update)) {
        return;
      }
      const notification: AcpSessionUpdateNotification = {
        sessionId: params.sessionId,
        update: params.update as AcpSessionUpdateNotification["update"],
      };
      for (const listener of this.updateListeners) {
        listener(notification);
      }
    });

    rpc.onRequest("session/request_permission", async (params) => {
      if (!isRecord(params) || typeof params.sessionId !== "string") {
        return { outcome: { outcome: "cancelled" } } satisfies AcpRequestPermissionResult;
      }
      const typed = params as AcpRequestPermissionParams;
      if (!this.permissionHandler) {
        return { outcome: { outcome: "cancelled" } } satisfies AcpRequestPermissionResult;
      }
      return this.permissionHandler(typed);
    });

    const spawnErrorPromise = new Promise<never>((_resolve, reject) => {
      child.once("error", (err) => {
        rpc.close(err);
        reject(new Error(`Failed to start Antigravity ACP (${binary}): ${err.message}`));
      });
    });

    child.once("exit", (code, sig) => {
      const detail = this.stderrTail
        ? `: ${this.stderrTail.split("\n").slice(-3).join(" | ")}`
        : "";
      const exitError = new Error(
        `Antigravity ACP exited (code=${code ?? "null"}, signal=${sig ?? "null"})${detail}`,
      );
      if (this.child === child) {
        this.child = undefined;
        this.initResult = undefined;
      }
      rpc.close(exitError);
      this.options.onExit?.({ code, signal: sig });
    });

    try {
      const initResult = await Promise.race([
        rpc.request<AcpInitializeResult>(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: {
              name: DEFAULT_CLIENT_NAME,
              version: this.options.clientVersion ?? DEFAULT_CLIENT_VERSION,
            },
          },
          { signal, timeoutMs: INITIALIZE_TIMEOUT_MS },
        ),
        spawnErrorPromise,
      ]);
      this.initResult = initResult;
      return initResult;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
}
