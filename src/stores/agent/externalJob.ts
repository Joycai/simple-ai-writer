/**
 * Execution path for conversations handed over to any registered external
 * subagent driver (`lib/extagent/registry`). Separate from `chatJob.ts` so the
 * regular model loop stays untouched.
 */

import i18n from "../../i18n";
import { chatAutoApproveKey, grantsExternalPermission } from "../../lib/agent/autoApprove";
import { stashedFilePath, writeStashedFile } from "../../lib/agent/chatStash";
import { appendAgentEventTo } from "../../lib/agent/events";
import { applyExternalDeltaToTurn, pickAutoAllowOptionId } from "../../lib/extagent/format";
import { getExternalAgent } from "../../lib/extagent/registry";
import type {
  ExternalAgentId,
  ExternalControlSet,
  ExternalPermissionRequest,
  ExternalTurnDelta,
} from "../../lib/extagent/types";
import { fileExists } from "../../lib/fs/fileio";
import { dataUrlToBytes, isImagePath } from "../../lib/fs/images";
import type { AttachedItem } from "../../lib/lore/aiTask";
import { notify } from "../../lib/notify";
import { pathKey, relativePathFrom, resolveWorkspacePath } from "../../lib/paths";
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

function appendTurnImage(turn: ChatTurn, path: string): ChatTurn {
  const key = pathKey(path);
  const existing = turn.images ?? [];
  if (existing.some((p) => pathKey(p) === key)) return turn;
  return { ...turn, images: [...existing, path] };
}

/**
 * Assemble the prompt text delegated to an external agent. No app system prompt
 * or lore entries are injected — only the author's quote, referenced file paths,
 * the currently open document path, and the author's own message.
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

function buildMetaExternalAgent(
  agentId: ExternalAgentId,
  sessionId: string | null,
  modelId: string | null,
  thoughtLevel: string | null,
) {
  return {
    kind: agentId,
    sessionId,
    ...(agentId === "agy" ? { acpSessionId: sessionId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

async function refreshWorkspaceAfterRun(refreshFileTree: () => Promise<void>): Promise<void> {
  try {
    await refreshFileTree();
    const editor = useEditorStore.getState();
    if (editor.filePath && !editor.isDirty && (await fileExists(editor.filePath))) {
      await editor.loadFile(editor.filePath);
    }
  } catch (err) {
    console.warn("[extagent] workspace refresh failed:", err);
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
  const { agentId, key, projectPath, assistantTurnId, message } = job;
  const driver = getExternalAgent(agentId);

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

  const pendingImageSaves: Promise<void>[] = [];
  const attachedImageKeys = new Set(
    job.refs.flatMap((r) => (r.kind === "image" && r.file?.path ? [pathKey(r.file.path)] : [])),
  );

  const onAbort = () => {
    cancelExternalPermissionsFor(set, get, key);
  };
  controller.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const existingChat = get().chats[key];
    const metaExt = existingChat?.meta?.externalAgent;
    const existingSessionId = metaExt?.sessionId ?? metaExt?.acpSessionId ?? null;
    const desiredModelId = existingChat?.externalModelId ?? metaExt?.modelId ?? null;
    const desiredThoughtLevel = existingChat?.externalThoughtLevel ?? metaExt?.thoughtLevel ?? null;
    const desiredModeId = existingChat?.externalModeId ?? null;

    const persistControlsIntoChat = (controls: ExternalControlSet) => {
      patchChat(set, key, (c) => {
        const modelId = controls.currentModel ?? c.externalModelId;
        const thoughtLevel = controls.currentThoughtLevel ?? c.externalThoughtLevel;
        return {
          externalConfig: controls,
          externalModelId: modelId,
          externalThoughtLevel: thoughtLevel,
          externalModeId: controls.currentMode ?? c.externalModeId,
          meta: c.meta?.externalAgent
            ? {
                ...c.meta,
                externalAgent: buildMetaExternalAgent(
                  agentId,
                  c.meta.externalAgent.sessionId ?? c.meta.externalAgent.acpSessionId ?? null,
                  modelId,
                  thoughtLevel,
                ),
              }
            : c.meta,
        };
      });
    };

    const handleDelta = (delta: ExternalTurnDelta) => {
      if (!current()) return;
      switch (delta.kind) {
        case "controls":
          persistControlsIntoChat(delta.controls);
          return;
        case "usage":
          patchChat(set, key, {
            externalUsage: { used: delta.used, size: delta.size },
          });
          return;
        case "inline-image":
          if (!delta.data || delta.data.length > MAX_INLINE_IMAGE_BASE64_CHARS) return;
          pendingImageSaves.push(
            (async () => {
              try {
                const dataUrl = delta.data.startsWith("data:")
                  ? delta.data
                  : `data:${delta.mimeType};base64,${delta.data}`;
                const { bytes, ext } = dataUrlToBytes(dataUrl);
                const stashId = get().ensureChatStash(key);
                const path = await stashedFilePath(projectPath, stashId, bytes, ext);
                await writeStashedFile(path, bytes);
                if (current()) {
                  patchAssistant((turn) => appendTurnImage(turn, path));
                }
              } catch (err) {
                console.warn("[extagent] failed to save inline image:", err);
              }
            })(),
          );
          return;
        case "file-image":
          pendingImageSaves.push(
            (async () => {
              const abs = resolveWorkspacePath(projectPath, delta.path);
              if (!abs || !isImagePath(abs) || attachedImageKeys.has(pathKey(abs))) return;
              try {
                if ((await fileExists(abs)) && current()) {
                  patchAssistant((turn) => appendTurnImage(turn, abs));
                }
              } catch (err) {
                console.warn("[extagent] failed to verify image location:", abs, err);
              }
            })(),
          );
          return;
        case "thought":
          return;
        case "text":
        case "tool-start":
        case "tool-update":
          patchAssistant((turn) => {
            const next = applyExternalDeltaToTurn({ text: turn.text, log: turn.log }, delta);
            if (next.text === turn.text && next.log === turn.log) return turn;
            return { ...turn, text: next.text, log: next.log };
          });
          return;
      }
    };

    const handlePermission = (req: ExternalPermissionRequest): Promise<string | null> => {
      if (!current()) return Promise.resolve(null);
      if (grantsExternalPermission(get().autoApprove, chatAutoApproveKey(key))) {
        const optionId = pickAutoAllowOptionId(req.options);
        if (optionId !== null) return Promise.resolve(optionId);
      }
      return new Promise<string | null>((resolve) => {
        const id = `extp-${++extPermSeq}`;
        const item: ExternalPermission = {
          id,
          chatKey: key,
          toolTitle: req.toolTitle,
          kind: req.kind,
          locations: req.locations,
          options: req.options,
          resolve,
          at: Date.now(),
        };
        set((s) => ({ externalPermissions: [...s.externalPermissions, item] }));
        noteCardFor(set, get, chatSurface(key));
        notify(
          "approval",
          i18n.t("notify.approvalTitle"),
          i18n.t("notify.externalPermission", { tool: item.toolTitle }),
        );
      });
    };

    const result = await driver.runTurn({
      projectPath,
      existingSessionId,
      warmSessionId: existingChat?.externalWarmSessionId ?? null,
      warmGeneration: existingChat?.externalWarmGeneration ?? null,
      desiredModelId,
      desiredThoughtLevel,
      desiredModeId,
      message,
      refs: job.refs,
      signal: controller.signal,
      onSessionBound: (sessionId, controls) => {
        patchChat(set, key, (c) => ({
          externalWarmSessionId: null,
          externalWarmGeneration: null,
          ...(controls ? { externalConfig: controls } : {}),
          ...(c.meta
            ? {
                meta: {
                  ...c.meta,
                  externalAgent: buildMetaExternalAgent(
                    agentId,
                    sessionId,
                    controls?.currentModel ?? c.externalModelId,
                    controls?.currentThoughtLevel ?? c.externalThoughtLevel,
                  ),
                },
              }
            : {}),
        }));
      },
      onRunStart: (modelName) => {
        patchAssistant((turn) => ({
          ...turn,
          log: appendAgentEventTo(turn.log, {
            kind: "run-start",
            task: agentId,
            modelName,
            agentic: true,
            at: Date.now(),
          }),
        }));
      },
      onDelta: handleDelta,
      onPermission: handlePermission,
    });

    if (result.controls) {
      persistControlsIntoChat(result.controls);
    }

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
    const msg = driver.isAuthError(err)
      ? i18n.t("acp.authRequired", { command: driver.meta.loginCommand })
      : err instanceof Error
        ? err.message
        : String(err);
    setError(msg);
  } finally {
    controller.signal.removeEventListener("abort", onAbort);
    await Promise.allSettled(pendingImageSaves);
    cancelExternalPermissionsFor(set, get, key);
    await refreshWorkspaceAfterRun(refreshFileTree);
  }
}
