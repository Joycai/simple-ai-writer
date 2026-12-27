/**
 * Antigravity (`agy acp`) external subagent driver.
 *
 * Window-level singleton subprocess, restarted when exe, projectPath, or
 * sandbox changes, and killed on shutdown / project switch / exit.
 */

import { invoke } from "@tauri-apps/api/core";
import { imageForModel } from "../../../image/normalize";
import type { AttachedItem } from "../../../lore/aiTask";
import { isExternalAgentBetaEnabled, makeAgentPrefs } from "../../flag";
import { isRpcAuthError, RpcConnection } from "../../rpc";
import type {
  ExternalAccountQuota,
  ExternalAgentDriver,
  ExternalAgentInfo,
  ExternalConfigKind,
  ExternalControlSet,
  ExternalPermissionRequest,
  ExternalRunTurnOptions,
} from "../../types";
import {
  AGY_DEFAULT_MODE_CHOICES,
  extractAcpControls,
  groupAgyModels,
  isElevatedAcpMode,
  patchConfigOptionValue,
} from "./configOptions";
import type {
  AcpConfigOption,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpPromptBlock,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
  AcpSessionUpdatePayload,
  AcpSetConfigOptionResult,
} from "./protocol";
import { acpUpdateToDeltas } from "./updates";
import { parseAgyUsageJson, pickAgyQuotaGroup } from "./usage";

const CLIENT_INFO = { name: "simple-ai-writer", version: "1.0.0" };
const prefs = makeAgentPrefs("app:acpAgyPath", "app:acpSandbox", true, "app:acpAgyDefaultMode");

function getEffectiveDefaultMode(): string {
  const saved = prefs.getDefaultMode();
  if (!saved || !AGY_DEFAULT_MODE_CHOICES.some((o) => o.value === saved)) return "default";
  if (isElevatedAcpMode(saved) && !prefs.isSandbox()) return "default";
  return saved;
}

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
  conn: RpcConnection;
  init: AcpInitializeResult;
}

let active: ActiveClient | null = null;
let starting: Promise<ActiveClient> | null = null;
let startingKey = "";
let generation = 0;
let cachedConfigOptions: AcpConfigOption[] | null = null;
let cachedQuota: ExternalAccountQuota | null = null;
let inFlightQuota: Promise<ExternalAccountQuota> | null = null;

const updateListeners = new Map<string, Set<SessionUpdateListener>>();
const permissionListeners = new Map<string, PermissionListener>();

function setCachedConfigOptions(options: AcpConfigOption[] | null): void {
  // Clamp elevated modes to the effective sandbox-gated default for fresh chats.
  cachedConfigOptions =
    options && options.length > 0
      ? patchConfigOptionValue(options, "mode", getEffectiveDefaultMode())
      : null;
}

function clientKey(exe: string, projectPath: string, sandbox: boolean): string {
  return `${exe}\0${projectPath}\0${sandbox ? "1" : "0"}`;
}

function registerSessionListeners(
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

function wireHandlers(conn: RpcConnection): void {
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

async function ensureAgy(projectPath: string): Promise<{
  conn: RpcConnection;
  init: AcpInitializeResult;
}> {
  if (!isExternalAgentBetaEnabled()) throw new Error("External agent Beta is disabled");
  const exe = prefs.getPath();
  if (!exe) throw new Error("Missing agy executable path");
  const sandbox = prefs.isSandbox();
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
    const conn = await RpcConnection.spawn({ kind: "agy", exe, cwd: projectPath, sandbox });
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

async function buildAcpPromptBlocks(
  projectPath: string,
  message: string,
  refs: readonly AttachedItem[],
  allowImages: boolean,
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = [{ type: "text", text: message }];
  if (!allowImages) return blocks;
  for (const r of refs) {
    if (r.kind !== "image" || !r.file?.path) continue;
    try {
      const img = await imageForModel(r.file.path, projectPath);
      const comma = img.dataUrl.indexOf(",");
      if (!img.dataUrl.startsWith("data:") || comma === -1) continue;
      const mimeType = img.dataUrl.slice(5, comma).replace(";base64", "").trim() || "image/png";
      const data = img.dataUrl.slice(comma + 1);
      if (!data) continue;
      blocks.push({ type: "image", data, mimeType });
    } catch (err) {
      console.warn("[agy] failed to encode attached image:", r.file.path, err);
    }
  }
  return blocks;
}

function modelLabel(
  models: AcpSessionNewResult["models"],
  configOptions?: AcpConfigOption[] | null,
): string {
  if (configOptions?.length) {
    const controls = extractAcpControls(configOptions);
    if (controls.currentModel) {
      return (
        controls.models.find((m) => m.value === controls.currentModel)?.name ??
        controls.currentModel
      );
    }
  }
  const currentId = models?.currentModelId;
  if (!currentId) return "agy";
  return models?.availableModels?.find((m) => m.modelId === currentId)?.name ?? currentId;
}

export const agyDriver: ExternalAgentDriver = {
  meta: {
    id: "agy",
    displayName: "Antigravity (agy)",
    loginCommand: "agy login",
    pathPlaceholderKey: "systemSettings.lab.acpPathPlaceholderAgy",
    supportsSandboxToggle: true,
    supportsQuota: true,
    defaultModeId: "default",
    defaultModeChoices: AGY_DEFAULT_MODE_CHOICES,
    isElevatedMode: isElevatedAcpMode,
    groupModels: groupAgyModels,
    pickRelevantQuotaGroup: pickAgyQuotaGroup,
  },

  isReady(): boolean {
    return isExternalAgentBetaEnabled() && prefs.getPath().length > 0;
  },
  getExePath: () => prefs.getPath(),
  setExePath: (path) => prefs.setPath(path),
  isSandbox: () => prefs.isSandbox(),
  setSandbox: (on) => {
    prefs.setSandbox(on);
    if (cachedConfigOptions) setCachedConfigOptions(cachedConfigOptions);
  },
  getDefaultMode: getEffectiveDefaultMode,
  setDefaultMode(modeId: string): void {
    const valid = AGY_DEFAULT_MODE_CHOICES.some((o) => o.value === modeId) ? modeId : "default";
    const safe = isElevatedAcpMode(valid) && !prefs.isSandbox() ? "default" : valid;
    prefs.setDefaultMode(safe);
    if (cachedConfigOptions) setCachedConfigOptions(cachedConfigOptions);
  },

  detect(): Promise<string[]> {
    return invoke<string[]>("acp_detect", { kind: "agy" });
  },

  async test(exePath: string, cwd: string): Promise<ExternalAgentInfo> {
    const exe = exePath.trim();
    if (!exe) throw new Error("Missing agy executable path");
    const conn = await RpcConnection.spawn({ kind: "agy", exe, cwd, sandbox: prefs.isSandbox() });
    try {
      const init = await conn.request<AcpInitializeResult>("initialize", buildInitParams());
      return {
        name: init.agentInfo?.name ?? "ACP Server",
        version: init.agentInfo?.version ?? "",
      };
    } finally {
      await conn.kill();
    }
  },

  getCachedControls(): ExternalControlSet | null {
    return cachedConfigOptions ? extractAcpControls(cachedConfigOptions) : null;
  },

  isGenerationCurrent(gen: number): boolean {
    return gen === generation && active !== null && !active.conn.isClosed;
  },

  async warmSession(projectPath: string) {
    const { conn } = await ensureAgy(projectPath);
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
      setCachedConfigOptions(configOptions);
    }
    return {
      sessionId: created.sessionId,
      controls: configOptions ? extractAcpControls(configOptions) : null,
      generation: myGen,
    };
  },

  async setConfigOption(
    projectPath: string,
    sessionId: string | null,
    configId: ExternalConfigKind,
    value: string,
  ): Promise<ExternalControlSet | null> {
    if (!sessionId) {
      if (cachedConfigOptions) {
        setCachedConfigOptions(patchConfigOptionValue(cachedConfigOptions, configId, value));
        return extractAcpControls(cachedConfigOptions);
      }
      return null;
    }
    const { conn } = await ensureAgy(projectPath);
    const res = await conn.request<AcpSetConfigOptionResult>("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
    if (Array.isArray(res?.configOptions)) {
      setCachedConfigOptions(res.configOptions);
      return extractAcpControls(res.configOptions);
    }
    return null;
  },

  async runTurn(opts: ExternalRunTurnOptions) {
    const { projectPath, signal } = opts;
    let unregister: (() => void) | null = null;
    let sessionId: string | null = null;
    let connRef: RpcConnection | null = null;
    const toolCallKinds = new Map<string, string>();

    const onAbort = () => {
      if (connRef && sessionId) {
        connRef.notify("session/cancel", { sessionId });
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const { conn, init } = await ensureAgy(projectPath);
      connRef = conn;
      if (signal.aborted) return { sessionId: opts.existingSessionId ?? "", controls: null };

      let sessionModels: AcpSessionNewResult["models"];
      let sessionConfig: AcpConfigOption[] | null = null;
      let usedWarmSession = false;

      if (opts.existingSessionId) {
        try {
          const loaded = await conn.request<AcpSessionLoadResult>("session/load", {
            sessionId: opts.existingSessionId,
            cwd: projectPath,
            mcpServers: [],
          });
          sessionId = opts.existingSessionId;
          sessionModels = loaded?.models;
          if (Array.isArray(loaded?.configOptions)) {
            sessionConfig = loaded.configOptions;
          }
        } catch (err) {
          if (isRpcAuthError(err)) throw err;
          // Fall back to a fresh session if the previous one is no longer available.
        }
      }

      if (
        !sessionId &&
        opts.warmSessionId &&
        opts.warmGeneration != null &&
        agyDriver.isGenerationCurrent(opts.warmGeneration)
      ) {
        sessionId = opts.warmSessionId;
        sessionConfig = cachedConfigOptions;
        usedWarmSession = true;
        opts.onSessionBound(sessionId, sessionConfig ? extractAcpControls(sessionConfig) : null);
      }

      if (!sessionId) {
        const created = await conn.request<AcpSessionNewResult>("session/new", {
          cwd: projectPath,
          mcpServers: [],
        });
        sessionId = created.sessionId;
        sessionModels = created.models;
        if (Array.isArray(created.configOptions)) {
          sessionConfig = created.configOptions;
        }
        opts.onSessionBound(sessionId, sessionConfig ? extractAcpControls(sessionConfig) : null);
      }

      if (signal.aborted) return { sessionId, controls: null };

      const handlePermission = (params: AcpRequestPermissionParams): Promise<string | null> => {
        const locations = (params.toolCall?.locations ?? [])
          .map((loc) => (typeof loc?.path === "string" ? loc.path : ""))
          .filter(Boolean);
        const req: ExternalPermissionRequest = {
          toolTitle: params.toolCall?.title || params.toolCall?.kind || "tool",
          kind: params.toolCall?.kind,
          locations,
          options: params.options,
        };
        return opts.onPermission(req);
      };

      unregister = registerSessionListeners(
        sessionId,
        (update) => {
          if (signal.aborted) return;
          if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
            sessionConfig = update.configOptions;
            setCachedConfigOptions(sessionConfig);
          } else if (
            update.sessionUpdate === "current_mode_update" &&
            typeof update.currentModeId === "string" &&
            sessionConfig
          ) {
            sessionConfig = patchConfigOptionValue(sessionConfig, "mode", update.currentModeId);
            opts.onDelta({ kind: "controls", controls: extractAcpControls(sessionConfig) });
            return;
          }
          for (const delta of acpUpdateToDeltas(update, toolCallKinds)) {
            opts.onDelta(delta);
          }
        },
        handlePermission,
      );

      if (sessionConfig) {
        setCachedConfigOptions(sessionConfig);
        opts.onDelta({ kind: "controls", controls: extractAcpControls(sessionConfig) });
      }

      const applyConfigIfNeeded = async (
        configId: ExternalConfigKind,
        desired: string | null,
        force = false,
      ) => {
        if (!desired || !sessionId) return;
        const controls = extractAcpControls(sessionConfig);
        const currentValue =
          configId === "model"
            ? controls.currentModel
            : configId === "thought_level"
              ? controls.currentThoughtLevel
              : controls.currentMode;
        const options =
          configId === "model"
            ? controls.models
            : configId === "thought_level"
              ? controls.thoughtLevels
              : controls.modes;
        if (!force && currentValue === desired) return;
        if (options.length > 0 && !options.some((o) => o.value === desired)) return;
        try {
          const res = await conn.request<AcpSetConfigOptionResult>("session/set_config_option", {
            sessionId,
            configId,
            value: desired,
          });
          if (Array.isArray(res?.configOptions)) {
            sessionConfig = res.configOptions;
            setCachedConfigOptions(sessionConfig);
            opts.onDelta({ kind: "controls", controls: extractAcpControls(sessionConfig) });
          }
        } catch (err) {
          if (isRpcAuthError(err)) throw err;
          console.warn(`[agy] failed to sync ${configId}:`, err);
        }
      };

      await applyConfigIfNeeded("model", opts.desiredModelId);
      await applyConfigIfNeeded("thought_level", opts.desiredThoughtLevel);
      const targetMode = opts.desiredModeId ?? getEffectiveDefaultMode();
      await applyConfigIfNeeded("mode", targetMode, usedWarmSession);

      if (signal.aborted) {
        return { sessionId, controls: sessionConfig ? extractAcpControls(sessionConfig) : null };
      }

      opts.onRunStart(modelLabel(sessionModels, sessionConfig));

      const allowImages = Boolean(init.agentCapabilities?.promptCapabilities?.image);
      const promptBlocks = await buildAcpPromptBlocks(projectPath, opts.message, opts.refs, allowImages);
      if (signal.aborted) {
        return { sessionId, controls: sessionConfig ? extractAcpControls(sessionConfig) : null };
      }

      await conn.request("session/prompt", {
        sessionId,
        prompt: promptBlocks,
      });

      return {
        sessionId,
        controls: sessionConfig ? extractAcpControls(sessionConfig) : null,
      };
    } finally {
      signal.removeEventListener("abort", onAbort);
      unregister?.();
    }
  },

  getCachedQuota(): ExternalAccountQuota | null {
    return cachedQuota;
  },

  async fetchQuota(projectPath: string, force = false): Promise<ExternalAccountQuota> {
    if (!isExternalAgentBetaEnabled()) throw new Error("External agent Beta is disabled");
    const exe = prefs.getPath();
    if (!exe) throw new Error("Missing agy executable path");
    if (!force && cachedQuota) return cachedQuota;
    if (inFlightQuota) return inFlightQuota;

    const myGen = generation;
    const run = (async () => {
      const raw = await invoke<string>("acp_usage", { exe, cwd: projectPath });
      const parsed = parseAgyUsageJson(raw);
      if (myGen === generation) cachedQuota = parsed;
      return parsed;
    })();

    inFlightQuota = run;
    try {
      return await run;
    } finally {
      if (inFlightQuota === run) inFlightQuota = null;
    }
  },

  isAuthError: isRpcAuthError,

  async shutdown(): Promise<void> {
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
  },
};
