/**
 * OpenAI Codex (`codex app-server --stdio`) external subagent driver.
 *
 * Uses the official unmodified `codex` binary over bidirectional JSON-RPC 2.0
 * stdio. Zero credential handling — relies on `codex login` on the user's machine.
 */

import { invoke } from "@tauri-apps/api/core";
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
  buildCodexControls,
  CODEX_MODES,
  DEFAULT_CODEX_MODE,
  groupCodexModels,
  isElevatedCodexMode,
  resolveCodexPolicy,
} from "./controls";
import type {
  CodexAgentMessageDelta,
  CodexCommandApprovalParams,
  CodexErrorNotification,
  CodexFileChangeApprovalParams,
  CodexGetAccountRateLimitsResponse,
  CodexInitializeParams,
  CodexInitializeResponse,
  CodexItemNotification,
  CodexModel,
  CodexModelListResponse,
  CodexReasoningDelta,
  CodexThreadItem,
  CodexThreadStartResponse,
  CodexTokenUsageNotification,
  CodexTurnCompletedNotification,
  CodexTurnStartResponse,
  CodexUserInput,
} from "./protocol";
import { parseCodexRateLimits, pickCodexQuotaGroup } from "./usage";

const CLIENT_INFO = {
  name: "simple-ai-writer",
  title: "Simple AI Writer",
  version: "1.0.0",
};

const prefs = makeAgentPrefs("app:extCodexPath", "app:extCodexSandbox", true, "app:extCodexDefaultMode");

function getEffectiveDefaultMode(): string {
  const saved = prefs.getDefaultMode();
  if (!saved || !CODEX_MODES.some((o) => o.value === saved)) return DEFAULT_CODEX_MODE;
  if (isElevatedCodexMode(saved) && !prefs.isSandbox()) return DEFAULT_CODEX_MODE;
  return saved;
}

function buildInitParams(): CodexInitializeParams {
  return { clientInfo: CLIENT_INFO, capabilities: null };
}

interface ThreadHandlers {
  onNotification: (method: string, params: unknown) => void;
  onCommandApproval: (params: CodexCommandApprovalParams) => Promise<string | null>;
  onFileApproval: (params: CodexFileChangeApprovalParams) => Promise<string | null>;
}

interface ActiveClient {
  exe: string;
  projectPath: string;
  conn: RpcConnection;
  init: CodexInitializeResponse;
}

let active: ActiveClient | null = null;
let starting: Promise<ActiveClient> | null = null;
let startingKey = "";
let generation = 0;
let cachedModels: CodexModel[] = [];
let cachedControls: ExternalControlSet | null = null;
let cachedQuota: ExternalAccountQuota | null = null;
let inFlightQuota: Promise<ExternalAccountQuota> | null = null;

const threadHandlers = new Map<string, ThreadHandlers>();

function setCachedControls(controls: ExternalControlSet | null): void {
  if (!controls) {
    cachedControls = null;
    return;
  }
  const effectiveDefault = getEffectiveDefaultMode();
  // Clamp elevated approval mode (`never`) to the effective sandbox-gated default.
  cachedControls =
    isElevatedCodexMode(controls.currentMode) && controls.currentMode !== effectiveDefault
      ? { ...controls, currentMode: effectiveDefault }
      : controls;
}

function clientKey(exe: string, projectPath: string): string {
  return `${exe}\0${projectPath}`;
}

function approvalOptions() {
  return [
    { optionId: "accept", name: "Allow once", kind: "allow_once" },
    { optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
    { optionId: "decline", name: "Decline", kind: "reject_once" },
  ];
}

function wireHandlers(conn: RpcConnection): void {
  conn.onAnyNotification((method, params) => {
    const threadId = (params as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId !== "string") return;
    threadHandlers.get(threadId)?.onNotification(method, params);
  });

  conn.onRequest("item/commandExecution/requestApproval", async (raw) => {
    const params = raw as CodexCommandApprovalParams | null;
    if (!params || typeof params.threadId !== "string") {
      return { decision: "cancel" };
    }
    const handler = threadHandlers.get(params.threadId);
    if (!handler) return { decision: "cancel" };
    const choice = await handler.onCommandApproval(params);
    return { decision: choice ?? "cancel" };
  });

  conn.onRequest("item/fileChange/requestApproval", async (raw) => {
    const params = raw as CodexFileChangeApprovalParams | null;
    if (!params || typeof params.threadId !== "string") {
      return { decision: "cancel" };
    }
    const handler = threadHandlers.get(params.threadId);
    if (!handler) return { decision: "cancel" };
    const choice = await handler.onFileApproval(params);
    return { decision: choice ?? "cancel" };
  });
}

async function fetchModels(conn: RpcConnection): Promise<CodexModel[]> {
  try {
    const res = await conn.request<CodexModelListResponse>("model/list", {
      includeHidden: false,
    });
    return Array.isArray(res?.data) ? res.data : [];
  } catch (err) {
    if (isRpcAuthError(err)) throw err;
    console.warn("[codex] model/list failed:", err);
    return [];
  }
}

async function ensureCodex(projectPath: string): Promise<{
  conn: RpcConnection;
  init: CodexInitializeResponse;
}> {
  if (!isExternalAgentBetaEnabled()) throw new Error("External agent Beta is disabled");
  const exe = prefs.getPath();
  if (!exe) throw new Error("Missing codex executable path");
  const key = clientKey(exe, projectPath);

  if (active && !active.conn.isClosed && active.exe === exe && active.projectPath === projectPath) {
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
    const conn = await RpcConnection.spawn({
      kind: "codex",
      exe,
      cwd: projectPath,
      sandbox: prefs.isSandbox(),
    });
    if (myGen !== generation) {
      await conn.kill();
      throw new Error("Codex connection was shut down while starting");
    }
    wireHandlers(conn);
    conn.onExit(() => {
      if (active?.conn === conn) {
        generation += 1;
        active = null;
      }
    });
    let init: CodexInitializeResponse;
    try {
      init = await conn.request<CodexInitializeResponse>("initialize", buildInitParams());
      conn.notify("initialized", {});
    } catch (err) {
      await conn.kill();
      throw err;
    }
    if (myGen !== generation) {
      await conn.kill();
      throw new Error("Codex connection was shut down while initializing");
    }
    const client: ActiveClient = { exe, projectPath, conn, init };
    active = client;

    const models = await fetchModels(conn);
    if (myGen === generation && models.length > 0) {
      cachedModels = models;
      const controls = buildCodexControls(
        models,
        cachedControls?.currentModel ?? null,
        cachedControls?.currentThoughtLevel ?? null,
        cachedControls?.currentMode ?? getEffectiveDefaultMode(),
      );
      setCachedControls(controls);
    }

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

function itemSummary(item: CodexThreadItem): {
  title: string;
  toolKind: string;
  argsSummary: string;
  locations: string[];
} | null {
  switch (item.type) {
    case "commandExecution":
      return {
        title: item.command?.trim() || "command",
        toolKind: "execute",
        argsSummary: item.command?.trim() ?? "",
        locations: [],
      };
    case "fileChange": {
      const paths = (item.changes ?? []).map((c) => c.path).filter(Boolean);
      return {
        title: "fileChange",
        toolKind: "edit",
        argsSummary: paths.join(", "),
        locations: paths,
      };
    }
    case "mcpToolCall":
      return {
        title: item.server && item.tool ? `${item.server}.${item.tool}` : item.tool || "mcp",
        toolKind: "tool",
        argsSummary: item.server ? `mcp · ${item.server}` : "mcp",
        locations: [],
      };
    case "webSearch":
      return {
        title: "webSearch",
        toolKind: "fetch",
        argsSummary: "",
        locations: [],
      };
    case "imageGeneration":
      return {
        title: "imageGeneration",
        toolKind: "image",
        argsSummary: item.savedPath ?? "",
        locations: item.savedPath ? [item.savedPath] : [],
      };
    default:
      return null;
  }
}

function buildCodexInput(opts: ExternalRunTurnOptions): CodexUserInput[] {
  const input: CodexUserInput[] = [
    { type: "text", text: opts.message, text_elements: [] },
  ];
  for (const r of opts.refs) {
    if (r.kind === "image" && r.file?.path) {
      input.push({ type: "localImage", path: r.file.path });
    }
  }
  return input;
}

export const codexDriver: ExternalAgentDriver = {
  meta: {
    id: "codex",
    displayName: "Codex",
    loginCommand: "codex login",
    pathPlaceholderKey: "systemSettings.lab.acpPathPlaceholderCodex",
    supportsSandboxToggle: true,
    supportsQuota: true,
    defaultModeId: DEFAULT_CODEX_MODE,
    defaultModeChoices: CODEX_MODES,
    isElevatedMode: isElevatedCodexMode,
    groupModels: groupCodexModels,
    pickRelevantQuotaGroup: pickCodexQuotaGroup,
  },

  isReady(): boolean {
    return isExternalAgentBetaEnabled() && prefs.getPath().length > 0;
  },
  getExePath: () => prefs.getPath(),
  setExePath: (path) => prefs.setPath(path),
  isSandbox: () => prefs.isSandbox(),
  setSandbox: (on) => prefs.setSandbox(on),
  getDefaultMode: getEffectiveDefaultMode,
  setDefaultMode(modeId: string): void {
    const valid = CODEX_MODES.some((o) => o.value === modeId) ? modeId : DEFAULT_CODEX_MODE;
    const safe = isElevatedCodexMode(valid) && !prefs.isSandbox() ? DEFAULT_CODEX_MODE : valid;
    prefs.setDefaultMode(safe);
  },

  detect(): Promise<string[]> {
    return invoke<string[]>("acp_detect", { kind: "codex" });
  },

  async test(exePath: string, cwd: string): Promise<ExternalAgentInfo> {
    const exe = exePath.trim();
    if (!exe) throw new Error("Missing codex executable path");
    const conn = await RpcConnection.spawn({
      kind: "codex",
      exe,
      cwd,
      sandbox: prefs.isSandbox(),
    });
    try {
      const init = await conn.request<CodexInitializeResponse>("initialize", buildInitParams());
      conn.notify("initialized", {});
      return {
        name: "Codex",
        version: init.userAgent || "",
      };
    } finally {
      await conn.kill();
    }
  },

  getCachedControls(): ExternalControlSet | null {
    return cachedControls;
  },

  isGenerationCurrent(gen: number): boolean {
    return gen === generation && active !== null && !active.conn.isClosed;
  },

  async warmSession(projectPath: string) {
    const { conn } = await ensureCodex(projectPath);
    const myGen = generation;
    if (cachedModels.length === 0) {
      const models = await fetchModels(conn);
      if (myGen === generation && models.length > 0) {
        cachedModels = models;
      }
    }
    const controls =
      cachedModels.length > 0
        ? buildCodexControls(
            cachedModels,
            cachedControls?.currentModel ?? null,
            cachedControls?.currentThoughtLevel ?? null,
            cachedControls?.currentMode ?? getEffectiveDefaultMode(),
          )
        : cachedControls;
    if (controls) setCachedControls(controls);
    return {
      sessionId: "",
      controls,
      generation: myGen,
    };
  },

  async setConfigOption(
    _projectPath: string,
    _sessionId: string | null,
    configId: ExternalConfigKind,
    value: string,
  ): Promise<ExternalControlSet | null> {
    const nextModel = configId === "model" ? value : cachedControls?.currentModel ?? null;
    const nextEffort =
      configId === "thought_level" ? value : cachedControls?.currentThoughtLevel ?? null;
    const nextMode = configId === "mode" ? value : cachedControls?.currentMode ?? getEffectiveDefaultMode();

    if (cachedModels.length > 0) {
      const rebuilt = buildCodexControls(cachedModels, nextModel, nextEffort, nextMode);
      setCachedControls(rebuilt);
      return rebuilt;
    }
    if (!cachedControls) return null;
    const patched: ExternalControlSet = {
      ...cachedControls,
      ...(configId === "model"
        ? { currentModel: value }
        : configId === "thought_level"
          ? { currentThoughtLevel: value }
          : { currentMode: value }),
    };
    setCachedControls(patched);
    return patched;
  },

  async runTurn(opts: ExternalRunTurnOptions) {
    const { projectPath, signal } = opts;
    const { conn } = await ensureCodex(projectPath);
    if (signal.aborted) return { sessionId: opts.existingSessionId ?? "", controls: cachedControls };

    const effectiveMode = opts.desiredModeId ?? getEffectiveDefaultMode();
    const policy = resolveCodexPolicy(effectiveMode, prefs.isSandbox(), projectPath);
    let threadId: string | null = null;
    let activeModel = opts.desiredModelId ?? cachedControls?.currentModel ?? null;
    let activeEffort = opts.desiredThoughtLevel ?? cachedControls?.currentThoughtLevel ?? null;

    if (opts.existingSessionId) {
      try {
        const resumed = await conn.request<CodexThreadStartResponse>("thread/resume", {
          threadId: opts.existingSessionId,
          cwd: projectPath,
          model: activeModel,
          approvalPolicy: policy.approvalPolicy,
          sandbox: policy.sandboxMode,
          excludeTurns: true,
        });
        threadId = resumed?.thread?.id || opts.existingSessionId;
        if (!activeModel && resumed?.model) activeModel = resumed.model;
        if (!activeEffort && resumed?.reasoningEffort) activeEffort = resumed.reasoningEffort;
      } catch (err) {
        if (isRpcAuthError(err)) throw err;
        // Previous thread is gone; start a fresh one below.
      }
    }

    if (!threadId) {
      const started = await conn.request<CodexThreadStartResponse>("thread/start", {
        cwd: projectPath,
        model: activeModel,
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandboxMode,
      });
      threadId = started.thread.id;
      if (!activeModel && started.model) activeModel = started.model;
      if (!activeEffort && started.reasoningEffort) activeEffort = started.reasoningEffort;
      opts.onSessionBound(
        threadId,
        cachedModels.length > 0
          ? buildCodexControls(
              cachedModels,
              activeModel,
              activeEffort,
              effectiveMode,
            )
          : cachedControls,
      );
    }

    if (signal.aborted) return { sessionId: threadId, controls: cachedControls };

    const controls =
      cachedModels.length > 0
        ? buildCodexControls(
            cachedModels,
            activeModel,
            activeEffort,
            effectiveMode,
          )
        : cachedControls;
    if (controls) {
      setCachedControls(controls);
      opts.onDelta({ kind: "controls", controls });
    }

    const modelName =
      controls?.models.find((m) => m.value === activeModel)?.name ?? activeModel ?? "Codex";
    opts.onRunStart(modelName);

    let turnId: string | null = null;
    let settled = false;
    let resolveDone: (() => void) | null = null;
    let rejectDone: ((err: unknown) => void) | null = null;

    const donePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // Prevent unhandled rejection if exit/abort/error fires while turn/start is still pending and throws.
    donePromise.catch(() => {});

    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) rejectDone?.(err);
      else resolveDone?.();
    };

    const onAbort = () => {
      if (turnId && threadId) {
        void conn.request("turn/interrupt", { threadId, turnId }).catch(() => {});
      }
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      finish(abortErr);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const offExit = conn.onExit((code) => {
      finish(new Error(`Codex process exited (code ${code ?? "null"})`));
    });

    threadHandlers.set(threadId, {
      onNotification(method, params) {
        if (signal.aborted) return;
        switch (method) {
          case "item/agentMessage/delta": {
            const p = params as CodexAgentMessageDelta;
            if (typeof p.delta === "string" && p.delta) {
              opts.onDelta({ kind: "text", text: p.delta });
            }
            break;
          }
          case "item/reasoning/summaryTextDelta":
          case "item/reasoning/textDelta": {
            const p = params as CodexReasoningDelta;
            if (typeof p.delta === "string" && p.delta) {
              opts.onDelta({ kind: "thought", text: p.delta });
            }
            break;
          }
          case "item/started": {
            const p = params as CodexItemNotification;
            const info = p?.item ? itemSummary(p.item) : null;
            if (info) {
              opts.onDelta({
                kind: "tool-start",
                callId: p.item.id,
                title: info.title,
                toolKind: info.toolKind,
                argsSummary: info.argsSummary,
                status: "in_progress",
              });
            }
            break;
          }
          case "item/completed": {
            const p = params as CodexItemNotification;
            const item = p?.item;
            if (!item) break;
            const info = itemSummary(item);
            if (info) {
              opts.onDelta({
                kind: "tool-update",
                callId: item.id,
                title: info.title,
                toolKind: info.toolKind,
                argsSummary: info.argsSummary,
                status: item.status ?? "completed",
                resultSummary:
                  typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined,
              });
            }
            if (
              item.type === "fileChange" &&
              item.status !== "failed" &&
              item.status !== "declined"
            ) {
              for (const loc of info?.locations ?? []) {
                opts.onDelta({ kind: "file-image", path: loc });
              }
            }
            if (item.type === "imageGeneration" && typeof item.savedPath === "string" && item.savedPath) {
              opts.onDelta({ kind: "file-image", path: item.savedPath });
            }
            break;
          }
          case "thread/tokenUsage/updated": {
            const p = params as CodexTokenUsageNotification;
            const size = p?.tokenUsage?.modelContextWindow;
            const used = p?.tokenUsage?.last?.totalTokens || p?.tokenUsage?.total?.totalTokens || 0;
            if (typeof size === "number" && size > 0) {
              opts.onDelta({ kind: "usage", used, size });
            }
            break;
          }
          case "turn/completed": {
            const p = params as CodexTurnCompletedNotification;
            if (turnId && p?.turn?.id && p.turn.id !== turnId) return;
            if (p?.turn?.status === "failed") {
              finish(new Error(p.turn.error?.message || "Codex turn failed"));
            } else {
              finish();
            }
            break;
          }
          case "error": {
            const p = params as CodexErrorNotification;
            if (p?.willRetry) return;
            finish(new Error(p?.error?.message || "Codex error"));
            break;
          }
          default:
            break;
        }
      },
      onCommandApproval(params) {
        const req: ExternalPermissionRequest = {
          toolTitle: params.command?.trim() || "command",
          kind: "execute",
          locations: params.cwd ? [params.cwd] : [],
          options: approvalOptions(),
        };
        return opts.onPermission(req);
      },
      onFileApproval(params) {
        const req: ExternalPermissionRequest = {
          toolTitle: params.reason?.trim() || "fileChange",
          kind: "edit",
          locations: params.grantRoot ? [params.grantRoot] : [],
          options: approvalOptions(),
        };
        return opts.onPermission(req);
      },
    });

    try {
      const turnRes = await conn.request<CodexTurnStartResponse>("turn/start", {
        threadId,
        input: buildCodexInput(opts),
        cwd: projectPath,
        model: activeModel,
        effort: activeEffort,
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
      });
      turnId = turnRes?.turn?.id ?? null;
      if (signal.aborted) {
        onAbort();
      }
      await donePromise;
      return { sessionId: threadId, controls };
    } finally {
      signal.removeEventListener("abort", onAbort);
      offExit();
      threadHandlers.delete(threadId);
    }
  },

  getCachedQuota(): ExternalAccountQuota | null {
    return cachedQuota;
  },

  async fetchQuota(projectPath: string, force = false): Promise<ExternalAccountQuota> {
    if (!isExternalAgentBetaEnabled()) throw new Error("External agent Beta is disabled");
    if (!prefs.getPath()) throw new Error("Missing codex executable path");
    if (!force && cachedQuota) return cachedQuota;
    if (inFlightQuota) return inFlightQuota;

    const myGen = generation;
    const run = (async () => {
      const { conn } = await ensureCodex(projectPath);
      const raw = await conn.request<CodexGetAccountRateLimitsResponse>(
        "account/rateLimits/read",
        undefined,
      );
      const parsed = parseCodexRateLimits(raw);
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
    cachedModels = [];
    cachedControls = null;
    cachedQuota = null;
    inFlightQuota = null;
    threadHandlers.clear();
    if (prev) {
      await prev.conn.kill();
    }
  },
};
