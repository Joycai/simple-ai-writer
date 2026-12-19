/**
 * Shared JSON-RPC 2.0 NDJSON connection over an external agent stdio subprocess.
 * Transport is injectable so unit tests run without Tauri.
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type { ExternalAgentId } from "./types";

export type RpcSpawnEvent =
  | { type: "line"; text: string }
  | { type: "stderr"; text: string }
  | { type: "exit"; code: number | null };

interface RpcSpawnRequest {
  kind: ExternalAgentId;
  exe: string;
  cwd: string;
  sandbox: boolean;
}

interface RpcTransport {
  write: (line: string) => Promise<void>;
  kill: () => Promise<void>;
}

export interface RpcTransportFactory {
  spawn: (
    req: RpcSpawnRequest,
    onEvent: (event: RpcSpawnEvent) => void,
  ) => Promise<RpcTransport>;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export function isRpcAuthError(error: unknown): boolean {
  if (error instanceof RpcError && error.code === -32000) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /auth|login|credential|unauthenticated|sign[\s_-]?in|unauthorized/i.test(msg);
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

type RequestHandler = (params: unknown) => Promise<unknown> | unknown;
type NotificationHandler = (params: unknown) => void;

const MAX_STDERR_TAIL = 8192;

const tauriTransportFactory: RpcTransportFactory = {
  async spawn(req, onEvent) {
    const channel = new Channel<RpcSpawnEvent>();
    channel.onmessage = onEvent;
    const id = await invoke<string>("acp_spawn", { req, onEvent: channel });
    return {
      write: (line: string) => invoke<void>("acp_write", { id, line }),
      kill: () => invoke<void>("acp_kill", { id }),
    };
  },
};

export class RpcConnection {
  private transport: RpcTransport | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private requestHandlers = new Map<string, RequestHandler>();
  private notificationHandlers = new Map<string, NotificationHandler>();
  private anyNotificationHandlers = new Set<(method: string, params: unknown) => void>();
  private exitListeners = new Set<(code: number | null) => void>();
  private stderrTail = "";
  private closed = false;

  private constructor() {}

  static async spawn(
    req: RpcSpawnRequest,
    factory: RpcTransportFactory = tauriTransportFactory,
  ): Promise<RpcConnection> {
    const conn = new RpcConnection();
    const transport = await factory.spawn(req, (event) => conn.handleEvent(event));
    conn.transport = transport;
    return conn;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get stderr(): string {
    return this.stderrTail.trim();
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  onAnyNotification(handler: (method: string, params: unknown) => void): () => void {
    this.anyNotificationHandlers.add(handler);
    return () => {
      this.anyNotificationHandlers.delete(handler);
    };
  }

  onExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed || !this.transport) {
      return Promise.reject(new Error("External agent connection is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      void this.transport!.write(payload).catch((err) => {
        if (this.pending.delete(id)) {
          reject(err);
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.transport) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    void this.transport.write(payload).catch(() => {
      // Best-effort notification; Exit event will fail pending requests.
    });
  }

  async kill(): Promise<void> {
    if (this.closed) return;
    const transport = this.transport;
    this.closeWith(new Error("External agent connection closed"));
    if (transport) {
      try {
        await transport.kill();
      } catch {
        // Process may have already exited.
      }
    }
  }

  private handleEvent(event: RpcSpawnEvent): void {
    if (event.type === "stderr") {
      this.stderrTail += (this.stderrTail ? "\n" : "") + event.text;
      if (this.stderrTail.length > MAX_STDERR_TAIL) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL);
      }
      return;
    }
    if (event.type === "exit") {
      const tail = this.stderr;
      const msg = tail
        ? `External agent process exited (code ${event.code ?? "null"}): ${tail}`
        : `External agent process exited (code ${event.code ?? "null"})`;
      this.closeWith(new Error(msg));
      for (const listener of this.exitListeners) listener(event.code);
      return;
    }
    this.handleLine(event.text);
  }

  private closeWith(reason: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.transport = null;
    for (const req of this.pending.values()) {
      req.reject(reason);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const err = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        pending.reject(
          new RpcError(
            typeof err.code === "number" ? err.code : -32000,
            typeof err.message === "string" ? err.message : "RPC error",
            err.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasMethod && !hasId) {
      const method = msg.method as string;
      const handler = this.notificationHandlers.get(method);
      handler?.(msg.params);
      for (const anyHandler of this.anyNotificationHandlers) {
        anyHandler(method, msg.params);
      }
      return;
    }

    if (hasMethod && hasId) {
      void this.handleIncomingRequest(msg.id as number | string, msg.method as string, msg.params);
    }
  }

  private async handleIncomingRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }
    try {
      const result = await handler(params);
      this.sendRaw({ jsonrpc: "2.0", id, result });
    } catch (err) {
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        error: {
          code: err instanceof RpcError ? err.code : -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private sendRaw(obj: Record<string, unknown>): void {
    if (this.closed || !this.transport) return;
    void this.transport.write(JSON.stringify(obj)).catch(() => {});
  }
}
