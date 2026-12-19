/**
 * Window-level ACP client singleton for the local `agy acp` process.
 * One process per window, lazily started on first send, restarted when exe,
 * projectPath, or sandbox changes, and killed on shutdown / project switch / exit.
 */

import { invoke } from "@tauri-apps/api/core";
import { AcpConnection } from "./connection";
import { patchConfigOptionValue } from "./configOptions";
import { getAgyPath, isAcpEnabled, isAcpSandbox } from "./flag";
import type {
  AcpAgentInfo,
  AcpConfigOption,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionUpdateParams,
  AcpSessionUpdatePayload,
  AcpSetConfigOptionResult,
} from "./protocol";

const CLIENT_INFO = { name: "simple-ai-writer", version: "1.0.0" };

function buildInitParams(): AcpInitializeParams {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: CLIENT_INFO,
  };
}

type SessionUpdateListener = (update: AcpSessionUpdatePayload) => void;
type PermissionListener = (params: AcpRequestPermissionParams) => Promise<string | null>;

interface ActiveClient {
  exe: string;
  projectPath: string;
  sandbox: boolean;
  conn: AcpConnection;
  init: AcpInitializeResult;
}

let active: ActiveClient | null = null;
let starting: Promise<ActiveClient> | null = null;
let startingKey = "";
let generation = 0;
let cachedConfigOptions: AcpConfigOption[] | null = null;

export function getCachedAcpConfigOptions(): AcpConfigOption[] | null {
  return cachedConfigOptions;
}

export function setCachedAcpConfigOptions(options: AcpConfigOption[] | null): void {
  // Never carry an elevated execution mode into a fresh chat via the window cache.
  cachedConfigOptions = options && options.length > 0
    ? patchConfigOptionValue(options, "mode", "default")
    : null;
}

const updateListeners = new Map<string, Set<SessionUpdateListener>>();
const permissionListeners = new Map<string, PermissionListener>();

function clientKey(exe: string, projectPath: string, sandbox: boolean): string {
  return `${exe}\0${projectPath}\0${sandbox ? "1" : "0"}`;
}

export function registerSessionListeners(
  sessionId: string,
  onUpdate: SessionUpdateListener,
  onPermission: PermissionListener,
): () => void {
  let set = updateListeners.get(sessionId);
  if (!set) {
    set = new Set();
    updateListeners.set(sessionId, set);
  }
  set.add(onUpdate);
  permissionListeners.set(sessionId, onPermission);
  return () => {
    const cur = updateListeners.get(sessionId);
    if (cur) {
      cur.delete(onUpdate);
      if (cur.size === 0) updateListeners.delete(sessionId);
    }
    if (permissionListeners.get(sessionId) === onPermission) {
      permissionListeners.delete(sessionId);
    }
  };
}

function wireHandlers(conn: AcpConnection): void {
  conn.onNotification("session/update", (raw) => {
    const params = raw as Partial<AcpSessionUpdateParams> | null;
    if (!params || typeof params.sessionId !== "string" || !params.update) return;
    const listeners = updateListeners.get(params.sessionId);
    if (!listeners) return;
    for (const listener of listeners) listener(params.update);
  });

  conn.onRequest("session/request_permission", async (raw): Promise<AcpRequestPermissionResult> => {
    const params = raw as Partial<AcpRequestPermissionParams> | null;
    if (!params || typeof params.sessionId !== "string" || !Array.isArray(params.options)) {
      return { outcome: { outcome: "cancelled" } };
    }
    const handler = permissionListeners.get(params.sessionId);
    if (!handler) {
      return { outcome: { outcome: "cancelled" } };
    }
    const optionId = await handler(params as AcpRequestPermissionParams);
    if (!optionId) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId } };
  });
}

export async function ensureAcp(projectPath: string): Promise<{
  conn: AcpConnection;
  init: AcpInitializeResult;
}> {
  if (!isAcpEnabled()) throw new Error("ACP external agent is disabled");
  const exe = getAgyPath();
  if (!exe) throw new Error("Missing agy executable path");
  const sandbox = isAcpSandbox();
  const key = clientKey(exe, projectPath, sandbox);

  if (
    active &&
    !active.conn.isClosed &&
    active.exe === exe &&
    active.projectPath === projectPath &&
    active.sandbox === sandbox
  ) {
    return { conn: active.conn, init: active.init };
  }

  if (starting && startingKey === key) {
    const client = await starting;
    return { conn: client.conn, init: client.init };
  }

  const myGen = generation;
  if (active) {
    const prev = active;
    active = null;
    await prev.conn.kill();
  }
  if (myGen !== generation) {
    throw new Error("ACP connection was shut down while restarting");
  }

  const run = (async () => {
    const conn = await AcpConnection.spawn({ exe, cwd: projectPath, sandbox });
    if (myGen !== generation) {
      await conn.kill();
      throw new Error("ACP connection was shut down while starting");
    }
    wireHandlers(conn);
    conn.onExit(() => {
      if (active?.conn === conn) active = null;
    });
    let init: AcpInitializeResult;
    try {
      init = await conn.request<AcpInitializeResult>("initialize", buildInitParams());
    } catch (err) {
      await conn.kill();
      throw err;
    }
    if (myGen !== generation) {
      await conn.kill();
      throw new Error("ACP connection was shut down while initializing");
    }
    const client: ActiveClient = { exe, projectPath, sandbox, conn, init };
    active = client;
    return client;
  })();

  starting = run;
  startingKey = key;
  try {
    const client = await run;
    return { conn: client.conn, init: client.init };
  } finally {
    if (starting === run) {
      starting = null;
      startingKey = "";
    }
  }
}

export async function shutdownAcp(): Promise<void> {
  generation += 1;
  const prev = active;
  active = null;
  starting = null;
  startingKey = "";
  cachedConfigOptions = null;
  updateListeners.clear();
  permissionListeners.clear();
  if (prev) {
    await prev.conn.kill();
  }
}

/** Update a live ACP session config option (`model` or `thought_level`). */
export async function setAcpSessionConfigOption(
  projectPath: string,
  sessionId: string,
  configId: string,
  value: string,
): Promise<AcpConfigOption[] | null> {
  const { conn } = await ensureAcp(projectPath);
  const res = await conn.request<AcpSetConfigOptionResult>("session/set_config_option", {
    sessionId,
    configId,
    value,
  });
  if (Array.isArray(res?.configOptions)) {
    setCachedAcpConfigOptions(res.configOptions);
    return res.configOptions;
  }
  return null;
}

export async function detectAgy(): Promise<string[]> {
  return invoke<string[]>("acp_detect");
}

/** Spawn a temporary agy acp process, run initialize, kill it, return agentInfo. */
export async function testAgy(exePath: string, cwd: string): Promise<AcpAgentInfo> {
  const exe = exePath.trim();
  if (!exe) throw new Error("Missing agy executable path");
  const conn = await AcpConnection.spawn({ exe, cwd, sandbox: isAcpSandbox() });
  try {
    const init = await conn.request<AcpInitializeResult>("initialize", buildInitParams());
    return {
      name: init.agentInfo?.name ?? "ACP Server",
      version: init.agentInfo?.version ?? "",
    };
  } finally {
    await conn.kill();
  }
}
