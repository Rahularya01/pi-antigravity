import { AcpClient, type AcpClientOptions } from "./process.ts";
import { snapshotActiveAgyProfile } from "./profiles.ts";
import type {
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionUpdateNotification,
} from "./protocol.ts";
import { resolveAcpHostIdleMs } from "./transport.ts";

const WARM_PROBE_SESSION_ID = "00000000-0000-4000-8000-000000000000";

export type AcpHostListener = {
  readonly busy: () => boolean;
  readonly onUpdate: (notification: AcpSessionUpdateNotification) => void;
  readonly onPermission: (
    params: AcpRequestPermissionParams,
  ) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult;
  readonly onClosed?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
};

export type AcpHostBackend = {
  readonly client: AcpClient;
  readonly listeners: Map<string, AcpHostListener>;
  retired: boolean;
};

export type AcpHostStats = {
  starts: number;
  startupMs: number;
  agentVersion?: string;
  binaryPath?: string;
  running: boolean;
  draining: number;
  activeSessions: number;
};

export type AcpHostOptions = {
  readonly cwd: string;
  readonly clientOptions?: AcpClientOptions;
  readonly clientFactory?: (options: AcpClientOptions) => AcpClient;
  readonly idleMs?: number;
};

/**
 * Multiplexes one warm `agy acp` child process across the main Pi chat session,
 * out-of-band helpers (compaction/naming/classifiers), web search, and image
 * generation within a workspace. Supports proactive `warm()` sign-in, idle
 * process reaping, and graceful `recycle()` draining.
 */
export class AcpHost {
  private readonly cwd: string;
  private readonly clientOptions: AcpClientOptions;
  private readonly clientFactory: (options: AcpClientOptions) => AcpClient;
  private readonly idleMs: number;
  private current?: Promise<AcpHostBackend>;
  private currentResolved?: AcpHostBackend;
  private readonly draining = new Set<AcpHostBackend>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private starts = 0;
  private startupMs = 0;
  private agentVersion?: string;
  private binaryPath?: string;
  private warmPromise?: Promise<void>;

  constructor(options: AcpHostOptions) {
    this.cwd = options.cwd;
    this.clientOptions = options.clientOptions ?? {};
    this.clientFactory = options.clientFactory ?? ((opts) => new AcpClient(opts));
    this.idleMs = options.idleMs ?? resolveAcpHostIdleMs();
  }

  get directory(): string {
    return this.cwd;
  }

  get isRunning(): boolean {
    return Boolean(this.currentResolved?.client.isAlive);
  }

  getStats(): AcpHostStats {
    const activeSessions = this.currentResolved?.listeners.size ?? 0;
    return {
      starts: this.starts,
      startupMs: this.startupMs,
      agentVersion: this.agentVersion ?? this.currentResolved?.client.agentInfo?.version,
      binaryPath: this.binaryPath ?? this.currentResolved?.client.binaryPath,
      running: Boolean(this.current && (this.currentResolved?.client.isAlive ?? true)),
      draining: this.draining.size,
      activeSessions,
    };
  }

  async get(signal?: AbortSignal): Promise<AcpHostBackend> {
    if (this.currentResolved && !this.currentResolved.client.isAlive) {
      this.current = undefined;
      this.currentResolved = undefined;
    }
    if (!this.current) {
      this.current = this.launch(signal);
    }
    this.touch();
    return this.current;
  }

  /**
   * Starts `agy acp` ahead of the first user turn and triggers sign-in via a
   * non-mutating nil-UUID `session/resume` probe (which creates no conversation).
   */
  async warm(signal?: AbortSignal): Promise<void> {
    if (this.currentResolved?.client.isAlive) return;
    if (this.warmPromise) return this.warmPromise;
    this.warmPromise = (async () => {
      try {
        const backend = await this.get(signal);
        if (backend.client.supportsSessionResume) {
          await backend.client
            .resumeSession(
              { sessionId: WARM_PROBE_SESSION_ID, cwd: this.cwd, mcpServers: [] },
              signal,
            )
            .catch(() => {});
        }
      } catch {
        // Warmup is best-effort; foreground prompts surface real startup errors.
      } finally {
        this.warmPromise = undefined;
      }
    })();
    return this.warmPromise;
  }

  /**
   * Mark the current process retired so active turns finish draining cleanly
   * while the next session launches on a fresh `agy acp` process.
   */
  async recycle(expected?: AcpHostBackend): Promise<void> {
    const previous = this.current;
    if (expected) {
      const resolved = await previous?.catch(() => undefined);
      if (resolved !== expected || previous !== this.current) return;
    }
    this.current = undefined;
    this.currentResolved = undefined;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const backend = await previous?.catch(() => undefined);
    if (!backend) return;
    backend.retired = true;
    this.draining.add(backend);
    this.touch();
  }

  touch(): void {
    for (const backend of [...this.draining]) {
      if (this.isBackendBusy(backend)) continue;
      this.draining.delete(backend);
      void backend.client.stop().catch(() => {});
    }
    if (!this.current || this.idleMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.reapIfIdle();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async stop(): Promise<Array<"exited" | "not-running" | "unconfirmed">> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const stopping = this.current;
    this.current = undefined;
    this.currentResolved = undefined;
    const backend = await stopping?.catch(() => undefined);
    const all = [backend, ...this.draining].filter(
      (item): item is AcpHostBackend => item !== undefined,
    );
    this.draining.clear();
    return Promise.all(all.map((item) => item.client.stop()));
  }

  private isBackendBusy(backend: AcpHostBackend): boolean {
    for (const listener of backend.listeners.values()) {
      if (listener.busy()) return true;
    }
    return false;
  }

  private async reapIfIdle(): Promise<void> {
    const checked = this.current;
    const backend = await checked?.catch(() => undefined);
    if (this.current === checked && backend && !this.isBackendBusy(backend)) {
      this.current = undefined;
      this.currentResolved = undefined;
      await backend.client.stop().catch(() => {});
      return;
    }
    if (this.current) this.touch();
  }

  private launch(signal?: AbortSignal): Promise<AcpHostBackend> {
    const forget = () => {
      if (this.current === mine) {
        this.current = undefined;
        this.currentResolved = undefined;
      }
    };
    const mine = this.startBackend(forget, signal);
    mine.catch(forget);
    return mine;
  }

  private async startBackend(onForget: () => void, signal?: AbortSignal): Promise<AcpHostBackend> {
    const startedAt = performance.now();
    const listeners = new Map<string, AcpHostListener>();
    const client = this.clientFactory({
      ...this.clientOptions,
      cwd: this.clientOptions.cwd ?? this.cwd,
      onExit: (info) => {
        onForget();
        for (const listener of listeners.values()) {
          listener.onClosed?.(info);
        }
        listeners.clear();
        this.clientOptions.onExit?.(info);
      },
    });

    client.onSessionUpdate((notification) => {
      const target = listeners.get(notification.sessionId);
      if (target) {
        target.onUpdate(notification);
      }
    });

    client.setPermissionHandler(async (params) => {
      const target = listeners.get(params.sessionId);
      if (!target) {
        return { outcome: { outcome: "cancelled" } };
      }
      return target.onPermission(params);
    });

    try {
      const init = await client.start(signal);
      this.starts += 1;
      this.startupMs = Math.round(performance.now() - startedAt);
      this.agentVersion = init.agentInfo?.version;
      this.binaryPath = client.binaryPath;
      const backend: AcpHostBackend = { client, listeners, retired: false };
      this.currentResolved = backend;
      return backend;
    } catch (error) {
      await client.stop().catch(() => {});
      throw error;
    }
  }
}

const SHARED_HOSTS_SYMBOL = Symbol.for("pi-antigravity.sharedAcpHosts.v1");

function getSharedHostsMap(): Map<string, AcpHost> {
  const store = globalThis as Record<PropertyKey, unknown>;
  let map = store[SHARED_HOSTS_SYMBOL] as Map<string, AcpHost> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, AcpHost>();
    store[SHARED_HOSTS_SYMBOL] = map;
  }
  return map;
}

function sharedHostKey(
  cwd: string,
  profile: string,
  binary?: string,
  dangerouslySkipPermissions?: boolean,
): string {
  return `${cwd}::${profile}::${binary ?? "default"}::${dangerouslySkipPermissions ? "skip" : "ask"}`;
}

export function getSharedAcpHost(options: {
  cwd: string;
  profile?: string;
  binary?: string;
  dangerouslySkipPermissions?: boolean;
}): AcpHost {
  const sharedHosts = getSharedHostsMap();
  const snapshot = snapshotActiveAgyProfile({ profile: options.profile });
  const key = sharedHostKey(
    options.cwd,
    snapshot.name,
    options.binary,
    options.dangerouslySkipPermissions,
  );
  const existing = sharedHosts.get(key);
  if (existing) return existing;
  const host = new AcpHost({
    cwd: options.cwd,
    clientOptions: {
      binary: options.binary,
      cwd: options.cwd,
      env: snapshot.env,
      dangerouslySkipPermissions: options.dangerouslySkipPermissions,
    },
  });
  sharedHosts.set(key, host);
  return host;
}

export async function shutdownAllSharedAcpHosts(): Promise<void> {
  const sharedHosts = getSharedHostsMap();
  const hosts = [...sharedHosts.values()];
  sharedHosts.clear();
  await Promise.allSettled(hosts.map((host) => host.stop()));
}
