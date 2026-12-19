/**
 * Window-level ACP client singleton for the local `agy acp` process.
 * One process per window, lazily started on first send, restarted when exe,
 * projectPath, or sandbox changes, and killed on shutdown / project switch / exit.
 */

import { invoke } from "@tauri-apps/api/core";
import { AcpConnection } from "./connection";
import { patchConfigOptionValue } from "./configOptions";
import { getAgyPath, isAcpEnabled, isAcpSandbox } from "./flag";
import { parseAcpUsageJson, type AcpAccountQuota } from "./usage";
import type {
  AcpAgentInfo,
  AcpConfigOption,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionNewResult,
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
let cachedQuota: AcpAccountQuota | null = null;
let inFlightQuota: Promise<AcpAccountQuota> | null = null;

export function getCachedAcpConfigOptions(): AcpConfigOption[] | null {
  return cachedConfigOptions;
}

export function setCachedAcpConfigOptions(options: AcpConfigOption[] | null): void {
  // Never carry an elevated execution mode into a fresh chat via the window cache.
  cachedConfigOptions = options && options.length > 0
    ? patchConfigOptionValue(options, "mode", "default")
    : null;
}

export function isAcpGenerationCurrent(gen: number): boolean {
  return gen === generation && active !== null && !active.conn.isClosed;
}

/**
 * Start `agy acp` (if needed) and open a fresh session so model/thought/mode
 * options are available before the author sends the first message.
 */
export async function warmAcpSession(projectPath: string): Promise<{
  sessionId: string;
  configOptions: AcpConfigOption[] | null;
  generation: number;
}> {
  const { conn } = await ensureAcp(projectPath);
  const myGen = generation;
  const created = await conn.request<AcpSessionNewResult>("session/new", {
    cwd: projectPath,
    mcpServers: [],
  });
  if (myGen !== generation) {
    throw new Error("ACP connection was shut down while warming session");
  }
  const configOptions = Array.isArray(created?.configOptions) ? created.configOptions : null;
  if (configOptions && configOptions.length > 0) {
    setCachedAcpConfigOptions(configOptions);
  }
  return {
    sessionId: created.sessionId,
    configOptions,
    generation: myGen,
  };
}

export function getCachedAcpQuota(): AcpAccountQuota | null {
  return cachedQuota;
}

/** Fetch account quota via `agy usage --json` (cached; deduped in flight). */
export async function fetchAcpQuota(
  projectPath: string,
  force = false,
): Promise<AcpAccountQuota> {
  if (!isAcpEnabled()) throw new Error("ACP external agent is disabled");
  const exe = getAgyPath();
  if (!exe) throw new Error("Missing agy executable path");
  if (!force && cachedQuota) return cachedQuota;
  if (inFlightQuota) return inFlightQuota;

  const myGen = generation;
  const run = (async () => {
    const raw = await invoke<string>("acp_usage", { exe, cwd: projectPath });
    const parsed = parseAcpUsageJson(raw);
    if (myGen === generation) {
      cachedQuota = parsed;
    }
    return parsed;
  })();

  inFlightQuota = run;
  try {
    return await run;
  } finally {
    if (inFlightQuota === run) inFlightQuota = null;
  }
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

  if (active) {
    generation += 1;
    const prev = active;
    active = null;
    await prev.conn.kill();
  }
  const myGen = generation;

  const run = (async () => {
    const conn = await AcpConnection.spawn({ exe, cwd: projectPath, sandbox });
    if (myGen !== generation) {
      await conn.kill();
      throw new Error("ACP connection was shut down while starting");
    }
    wireHandlers(conn);
    conn.onExit(() => {
      if (active?.conn === conn) {
        generation += 1;
        active = null;
      }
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
  cachedQuota = null;
  inFlightQuota = null;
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
