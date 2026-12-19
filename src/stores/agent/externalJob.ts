/**
 * Execution path for conversations handed over to the external `agy acp` agent.
 * Separate from `chatJob.ts` so the regular model loop stays untouched.
 */

import i18n from "../../i18n";
import {
  ensureAcp,
  getCachedAcpConfigOptions,
  isAcpGenerationCurrent,
  registerSessionListeners,
  setCachedAcpConfigOptions,
} from "../../lib/acp/client";
import { extractAcpControls, isElevatedAcpMode, patchConfigOptionValue } from "../../lib/acp/configOptions";
import { isAcpAuthError } from "../../lib/acp/connection";
import type {
  AcpConfigOption,
  AcpInitializeResult,
  AcpPromptBlock,
  AcpRequestPermissionParams,
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSetConfigOptionResult,
} from "../../lib/acp/protocol";
import {
  applyAcpSessionUpdate,
  extractAcpImageLocations,
  extractAcpImages,
} from "../../lib/acp/updates";
import { stashedFilePath, writeStashedFile } from "../../lib/agent/chatStash";
import { appendAgentEventTo } from "../../lib/agent/events";
import type { AttachedItem } from "../../lib/lore/aiTask";
import { fileExists } from "../../lib/fs/fileio";
import { dataUrlToBytes, isImagePath } from "../../lib/fs/images";
import { imageForModel } from "../../lib/image/normalize";
import { pathKey, relativePathFrom, resolveWorkspacePath } from "../../lib/paths";
import { notify } from "../../lib/notify";
import { useEditorStore } from "../editorStore";
import type { AgentState, ChatTurn, ExternalChatJob, ExternalPermission, LiveChat } from "./types";

type Set = (fn: Partial<AgentState> | ((s: AgentState) => Partial<AgentState>)) => void;
type Get = () => AgentState;

interface ExternalJobHelpers {
  chatSurface: (key: string) => string;
  noteCardFor: (set: Set, get: Get, surface: string | undefined) => void;
  patchChat: (
    set: Set,
    key: string,
    patch: Partial<LiveChat> | ((c: LiveChat) => Partial<LiveChat>),
  ) => void;
  refreshFileTree: () => Promise<void>;
}

let extPermSeq = 0;
const MAX_INLINE_IMAGE_BASE64_CHARS = 34 * 1024 * 1024;

function supportsAcpPromptImages(init: AcpInitializeResult): boolean {
  return Boolean(init.agentCapabilities?.promptCapabilities?.image);
}

function appendTurnImage(turn: ChatTurn, path: string): ChatTurn {
  const key = pathKey(path);
  const existing = turn.images ?? [];
  if (existing.some((p) => pathKey(p) === key)) return turn;
  return { ...turn, images: [...existing, path] };
}

/**
 * Build ACP prompt content blocks: always starts with the text prompt, and
 * appends resized `image` blocks when agy advertises `promptCapabilities.image`.
 */
export async function buildExternalPromptBlocks(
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
      console.warn("[acp] failed to encode attached image:", r.file.path, err);
    }
  }
  return blocks;
}

/**
 * Assemble the prompt text delegated to agy. No app system prompt or lore
 * entries are injected — only the author's quote, referenced file paths, the
 * currently open document path, and the author's own message.
 */
export function buildExternalPrompt(
  projectPath: string,
  message: string,
  quoted: string | undefined,
  refs: readonly AttachedItem[],
  activeFilePath: string | null | undefined,
): string {
  const parts: string[] = [];
  if (quoted && quoted.trim()) {
    const quotedLines = quoted
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    parts.push(quotedLines);
  }
  const refPaths = refs
    .filter((r): r is Exclude<AttachedItem, { kind: "lore" }> => r.kind !== "lore" && Boolean(r.file?.path))
    .map((r) => relativePathFrom(projectPath, r.file.path));
  if (refPaths.length > 0) {
    parts.push(`引用的文件：\n${refPaths.map((p) => `- ${p}`).join("\n")}`);
  }
  if (activeFilePath) {
    parts.push(`(Currently open document: ${relativePathFrom(projectPath, activeFilePath)})`);
  }
  if (message.trim()) {
    parts.push(message.trim());
  }
  return parts.join("\n\n");
}

/** Cancel and remove every pending external permission card for a chat key. */
export function cancelExternalPermissionsFor(set: Set, get: Get, chatKey: string): void {
  const mine = get().externalPermissions.filter((p) => p.chatKey === chatKey);
  if (mine.length === 0) return;
  set((s) => ({
    externalPermissions: s.externalPermissions.filter((p) => p.chatKey !== chatKey),
  }));
  for (const item of mine) item.resolve(null);
}

function modelLabel(
  models: AcpSessionNewResult["models"],
  configOptions?: AcpConfigOption[] | null,
): string {
  if (configOptions?.length) {
    const controls = extractAcpControls(configOptions);
    if (controls.currentModel) {
      return controls.models.find((m) => m.value === controls.currentModel)?.name ?? controls.currentModel;
    }
  }
  const currentId = models?.currentModelId;
  if (!currentId) return "agy";
  return models?.availableModels?.find((m) => m.modelId === currentId)?.name ?? currentId;
}

async function refreshWorkspaceAfterRun(refreshFileTree: () => Promise<void>): Promise<void> {
  try {
    await refreshFileTree();
    const editor = useEditorStore.getState();
    if (editor.filePath && !editor.isDirty && (await fileExists(editor.filePath))) {
      await editor.loadFile(editor.filePath);
    }
  } catch (err) {
    console.warn("[acp] workspace refresh failed:", err);
  }
}

export async function executeExternalJob(
  job: ExternalChatJob,
  set: Set,
  get: Get,
  controller: AbortController,
  current: () => boolean,
  helpers: ExternalJobHelpers,
): Promise<void> {
  const { chatSurface, noteCardFor, patchChat, refreshFileTree } = helpers;
  const { key, projectPath, assistantTurnId, message } = job;
  const patchAssistant = (patch: (turn: ChatTurn) => ChatTurn) =>
    patchChat(set, key, (c) => ({
      turns: c.turns.map((tn) => (tn.id === assistantTurnId ? patch(tn) : tn)),
    }));

  const setError = (msg: string) => {
    patchChat(set, key, (c) => ({
      error: msg,
      turns: c.turns.map((tn) =>
        tn.id === assistantTurnId
          ? { ...tn, log: appendAgentEventTo(tn.log, { kind: "run-error", message: msg, at: Date.now() }) }
          : tn,
      ),
    }));
  };

  let unregister: (() => void) | null = null;
  let sessionId: string | null = null;
  let connRef: Awaited<ReturnType<typeof ensureAcp>>["conn"] | null = null;
  const pendingImageSaves: Promise<void>[] = [];
  const toolCallKinds = new Map<string, string>();
  const attachedImageKeys = new Set(
    job.refs.flatMap((r) => (r.kind === "image" && r.file?.path ? [pathKey(r.file.path)] : [])),
  );

  const onAbort = () => {
    if (connRef && sessionId) {
      connRef.notify("session/cancel", { sessionId });
    }
    cancelExternalPermissionsFor(set, get, key);
  };
  controller.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const { conn, init } = await ensureAcp(projectPath);
    connRef = conn;
    if (!current()) return;

    const existingChat = get().chats[key];
    const existingId = existingChat?.meta?.externalAgent?.acpSessionId ?? null;
    let sessionModels: AcpSessionNewResult["models"];
    let sessionConfig: AcpConfigOption[] | null = null;

    if (existingId) {
      try {
        const loaded = await conn.request<AcpSessionLoadResult>("session/load", {
          sessionId: existingId,
          cwd: projectPath,
          mcpServers: [],
        });
        sessionId = existingId;
        sessionModels = loaded?.models;
        if (Array.isArray(loaded?.configOptions)) {
          sessionConfig = loaded.configOptions;
        }
      } catch (err) {
        if (isAcpAuthError(err)) throw err;
        // Fall back to a fresh session if the previous one is no longer available.
      }
    }

    if (
      !sessionId &&
      existingChat?.externalWarmSessionId &&
      existingChat.externalWarmGeneration != null &&
      isAcpGenerationCurrent(existingChat.externalWarmGeneration)
    ) {
      sessionId = existingChat.externalWarmSessionId;
      sessionConfig = existingChat.externalConfig ?? getCachedAcpConfigOptions();
      patchChat(set, key, (c) => ({
        externalWarmSessionId: null,
        externalWarmGeneration: null,
        ...(c.meta
          ? {
              meta: {
                ...c.meta,
                externalAgent: {
                  kind: "agy",
                  acpSessionId: sessionId,
                  ...(c.externalModelId ? { modelId: c.externalModelId } : {}),
                  ...(c.externalThoughtLevel ? { thoughtLevel: c.externalThoughtLevel } : {}),
                },
              },
            }
          : {}),
      }));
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
      patchChat(set, key, (c) => {
        if (!c.meta) return {};
        return {
          externalWarmSessionId: null,
          externalWarmGeneration: null,
          meta: {
            ...c.meta,
            externalAgent: {
              kind: "agy",
              acpSessionId: sessionId,
              ...(c.externalModelId ? { modelId: c.externalModelId } : {}),
              ...(c.externalThoughtLevel ? { thoughtLevel: c.externalThoughtLevel } : {}),
            },
          },
        };
      });
    }

    if (!current()) return;

    const onPermission = (params: AcpRequestPermissionParams): Promise<string | null> => {
      if (!current()) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        const id = `extp-${++extPermSeq}`;
        const locations = (params.toolCall?.locations ?? [])
          .map((loc) => (typeof loc?.path === "string" ? loc.path : ""))
          .filter(Boolean);
        const item: ExternalPermission = {
          id,
          chatKey: key,
          toolTitle: params.toolCall?.title || params.toolCall?.kind || "tool",
          kind: params.toolCall?.kind,
          locations,
          options: params.options,
          resolve,
          at: Date.now(),
        };
        set((s) => ({ externalPermissions: [...s.externalPermissions, item] }));
        noteCardFor(set, get, chatSurface(key));
        notify("approval", i18n.t("notify.approvalTitle"), i18n.t("notify.externalPermission", { tool: item.toolTitle }));
      });
    };

    // Register before config sync so early `usage_update` / `config_option_update` notifications are never missed.
    unregister = registerSessionListeners(
      sessionId,
      (update) => {
        if (!current()) return;
        if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          const opts = update.configOptions;
          setCachedAcpConfigOptions(opts);
          const controls = extractAcpControls(opts);
          patchChat(set, key, (c) => ({
            externalConfig: opts,
            externalModelId: controls.currentModel ?? c.externalModelId,
            externalThoughtLevel: controls.currentThoughtLevel ?? c.externalThoughtLevel,
            externalModeId: controls.currentMode ?? c.externalModeId,
            meta: c.meta?.externalAgent
              ? {
                  ...c.meta,
                  externalAgent: {
                    ...c.meta.externalAgent,
                    ...(controls.currentModel ? { modelId: controls.currentModel } : {}),
                    ...(controls.currentThoughtLevel ? { thoughtLevel: controls.currentThoughtLevel } : {}),
                  },
                }
              : c.meta,
          }));
          return;
        }
        if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
          const modeId = update.currentModeId;
          patchChat(set, key, (c) => ({
            externalModeId: modeId,
            externalConfig: c.externalConfig
              ? patchConfigOptionValue(c.externalConfig, "mode", modeId)
              : c.externalConfig,
          }));
          return;
        }
        if (
          update.sessionUpdate === "usage_update" &&
          typeof update.used === "number" &&
          typeof update.size === "number" &&
          update.size > 0
        ) {
          patchChat(set, key, {
            externalUsage: { used: update.used, size: update.size },
          });
          return;
        }
        if (typeof update.toolCallId === "string" && typeof update.kind === "string" && update.kind.trim()) {
          toolCallKinds.set(update.toolCallId, update.kind.trim());
        }
        const inlineImages = extractAcpImages(update);
        if (inlineImages.length > 0) {
          pendingImageSaves.push(
            (async () => {
              for (const img of inlineImages) {
                if (!img.data || img.data.length > MAX_INLINE_IMAGE_BASE64_CHARS) continue;
                try {
                  const dataUrl = img.data.startsWith("data:")
                    ? img.data
                    : `data:${img.mimeType};base64,${img.data}`;
                  const { bytes, ext } = dataUrlToBytes(dataUrl);
                  const stashId = get().ensureChatStash(key);
                  const path = await stashedFilePath(projectPath, stashId, bytes, ext);
                  await writeStashedFile(path, bytes);
                  if (current()) {
                    patchAssistant((turn) => appendTurnImage(turn, path));
                  }
                } catch (err) {
                  console.warn("[acp] failed to save inline image:", err);
                }
              }
            })(),
          );
        } else {
          const toolKind =
            typeof update.toolCallId === "string" ? toolCallKinds.get(update.toolCallId) : undefined;
          const locPaths = extractAcpImageLocations(update, toolKind);
          if (locPaths.length > 0) {
            pendingImageSaves.push(
              (async () => {
                for (const raw of locPaths) {
                  const abs = resolveWorkspacePath(projectPath, raw);
                  if (!abs || !isImagePath(abs) || attachedImageKeys.has(pathKey(abs))) continue;
                  try {
                    if ((await fileExists(abs)) && current()) {
                      patchAssistant((turn) => appendTurnImage(turn, abs));
                    }
                  } catch (err) {
                    console.warn("[acp] failed to verify image location:", abs, err);
                  }
                }
              })(),
            );
          }
        }
        patchAssistant((turn) => {
          const next = applyAcpSessionUpdate({ text: turn.text, log: turn.log }, update);
          if (next.text === turn.text && next.log === turn.log) return turn;
          return { ...turn, text: next.text, log: next.log };
        });
      },
      onPermission,
    );

    if (sessionConfig) {
      setCachedAcpConfigOptions(sessionConfig);
      patchChat(set, key, { externalConfig: sessionConfig });
    }

    // Re-apply author's desired model / thought_level / mode if different from what agy reports.
    const latestChat = get().chats[key];
    const desiredModel = latestChat?.externalModelId ?? latestChat?.meta?.externalAgent?.modelId ?? null;
    const desiredThought = latestChat?.externalThoughtLevel ?? latestChat?.meta?.externalAgent?.thoughtLevel ?? null;
    const desiredMode = latestChat?.externalModeId ?? null;
    const applyConfigIfNeeded = async (configId: "model" | "thought_level" | "mode", desired: string | null) => {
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
      if (currentValue === desired) return;
      if (options.length > 0 && !options.some((o) => o.value === desired)) return;
      try {
        const res = await conn.request<AcpSetConfigOptionResult>("session/set_config_option", {
          sessionId,
          configId,
          value: desired,
        });
        if (Array.isArray(res?.configOptions)) {
          sessionConfig = res.configOptions;
          setCachedAcpConfigOptions(sessionConfig);
          patchChat(set, key, { externalConfig: sessionConfig });
        }
      } catch (err) {
        if (isAcpAuthError(err)) throw err;
        console.warn(`[acp] failed to sync ${configId}:`, err);
      }
    };

    await applyConfigIfNeeded("model", desiredModel);
    await applyConfigIfNeeded("thought_level", desiredThought);
    if (desiredMode) {
      await applyConfigIfNeeded("mode", desiredMode);
    } else if (isElevatedAcpMode(extractAcpControls(sessionConfig).currentMode)) {
      // Never carry an elevated mode across session loads/restarts without explicit re-selection.
      await applyConfigIfNeeded("mode", "default");
    }

    if (!current()) return;

    // Persist effective model / thought_level into meta so restored sessions match.
    if (sessionConfig) {
      const effective = extractAcpControls(sessionConfig);
      patchChat(set, key, (c) => {
        const modelId = effective.currentModel ?? c.externalModelId;
        const thoughtLevel = effective.currentThoughtLevel ?? c.externalThoughtLevel;
        return {
          externalModelId: modelId,
          externalThoughtLevel: thoughtLevel,
          meta: c.meta?.externalAgent
            ? {
                ...c.meta,
                externalAgent: {
                  ...c.meta.externalAgent,
                  ...(modelId ? { modelId } : {}),
                  ...(thoughtLevel ? { thoughtLevel } : {}),
                },
              }
            : c.meta,
        };
      });
    }

    patchAssistant((turn) => ({
      ...turn,
      log: appendAgentEventTo(turn.log, {
        kind: "run-start",
        task: "agy",
        modelName: modelLabel(sessionModels, sessionConfig),
        agentic: true,
        at: Date.now(),
      }),
    }));

    const promptBlocks = await buildExternalPromptBlocks(
      projectPath,
      message,
      job.refs,
      supportsAcpPromptImages(init),
    );
    if (!current()) return;

    await conn.request("session/prompt", {
      sessionId,
      prompt: promptBlocks,
    });

    await Promise.allSettled(pendingImageSaves);

    if (!current()) return;
    patchAssistant((turn) => ({
      ...turn,
      log: appendAgentEventTo(turn.log, {
        kind: "run-done",
        inputTokens: 0,
        outputTokens: 0,
        at: Date.now(),
      }),
    }));
  } catch (err) {
    if (!current()) return;
    if (err instanceof Error && err.name === "AbortError") return;
    const msg = isAcpAuthError(err)
      ? i18n.t("acp.authRequired")
      : err instanceof Error
        ? err.message
        : String(err);
    setError(msg);
  } finally {
    controller.signal.removeEventListener("abort", onAbort);
    unregister?.();
    await Promise.allSettled(pendingImageSaves);
    cancelExternalPermissionsFor(set, get, key);
    await refreshWorkspaceAfterRun(refreshFileTree);
  }
}
