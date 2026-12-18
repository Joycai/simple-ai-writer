/**
 * Drag-and-drop attachment handler for chat, roleplay, and lore composers.
 *
 * Only PNG/JPEG/WebP/GIF images and `.txt` files are accepted; everything else
 * is rejected with a clear inline message. Accepted files are written into the
 * target's temporary stash under `.ai-writer/tmp/` and turned into ordinary
 * `AttachedItem`s through `attachProjectFile`.
 */

import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { MAX_MESSAGE_IMAGES } from "../../lib/agent/chatRefs";
import {
  dropScratchFilePath,
  enqueueChatAttachment,
  roleplayStashedFilePath,
  stashedFilePath,
  writeStashedFile,
} from "../../lib/agent/chatStash";
import {
  hasDraggedFiles,
  MAX_DROP_TEXT_BYTES,
  partitionDroppedFiles,
  sanitizeDropFileName,
  type DroppedFileSpec,
} from "../../lib/agent/dropFiles";
import { attachedKey, attachProjectFile, type AttachedItem } from "../../lib/lore/aiTask";
import { useAgentStore } from "../../stores/agentStore";
import { useProjectStore } from "../../stores/projectStore";
import { useRoleplayStore } from "../../stores/roleplayStore";

type DropTarget =
  | { kind: "chat"; chatKey: string }
  | { kind: "roleplay"; agentId: string }
  | { kind: "scratch" };

interface UseDropAttachmentsOptions {
  enabled: boolean;
  target: DropTarget;
  getCurrentRefs: () => readonly AttachedItem[];
  setRefs: (update: (prev: AttachedItem[]) => AttachedItem[]) => void;
  setError: (message: string | null) => void;
  onAttached?: () => void;
}

interface RawDropEntry {
  file: File | null;
  name: string;
  type: string;
  isDirectory?: boolean;
}

interface CapturedDropContext {
  target: DropTarget;
  getCurrentRefs: () => readonly AttachedItem[];
  setRefs: (update: (prev: AttachedItem[]) => AttachedItem[]) => void;
  setError: (message: string | null) => void;
  onAttached?: () => void;
}

const dropQueues = new Map<string, Promise<void>>();

function queueKeyFor(target: DropTarget): string {
  switch (target.kind) {
    case "chat":
      return `chat:${target.chatKey}`;
    case "roleplay":
      return `roleplay:${target.agentId}`;
    case "scratch":
      return "scratch";
  }
}

function snapshotDroppedEntries(dt: DataTransfer): RawDropEntry[] {
  const items = Array.from(dt.items ?? []);
  if (items.length > 0) {
    const out: RawDropEntry[] = [];
    for (const item of items) {
      if (item.kind !== "file") continue;
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean; name?: string } | null }
      ).webkitGetAsEntry?.();
      const isDirectory = Boolean(entry?.isDirectory);
      const file = item.getAsFile();
      if (file) {
        out.push({ file, name: file.name, type: file.type, isDirectory });
      } else if (isDirectory) {
        out.push({ file: null, name: entry?.name ?? "?", type: "", isDirectory: true });
      }
    }
    if (out.length > 0) return out;
  }
  return Array.from(dt.files ?? []).map((file) => ({
    file,
    name: file.name,
    type: file.type,
    isDirectory: false,
  }));
}

export function useDropAttachments({
  enabled,
  target,
  getCurrentRefs,
  setRefs,
  setError,
  onAttached,
}: UseDropAttachmentsOptions) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const [localDroppingCount, setLocalDroppingCount] = useState(0);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const latestRef = useRef({ enabled, target, getCurrentRefs, setRefs, setError, onAttached });
  latestRef.current = { enabled, target, getCurrentRefs, setRefs, setError, onAttached };

  useEffect(() => {
    if (!enabled && dragging) {
      dragDepthRef.current = 0;
      setDragging(false);
    }
  }, [enabled, dragging]);

  useEffect(() => {
    if (!dragging) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [dragging]);

  const enqueueDrop = useCallback((captured: CapturedDropContext, job: () => Promise<void>) => {
    const curTarget = captured.target;
    if (curTarget.kind === "chat") {
      enqueueChatAttachment(curTarget.chatKey, job);
      return;
    }
    const key = queueKeyFor(curTarget);
    if (mountedRef.current) setLocalDroppingCount((n) => n + 1);

    const next = (dropQueues.get(key) ?? Promise.resolve())
      .then(job)
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setLocalDroppingCount((n) => Math.max(0, n - 1));
        if (dropQueues.get(key) === next) dropQueues.delete(key);
      });
    dropQueues.set(key, next);
  }, []);

  const takeDropped = useCallback(async (
    captured: CapturedDropContext,
    accepted: { file: RawDropEntry; spec: DroppedFileSpec }[],
    rejected: string[],
  ) => {
    const {
      target: curTarget,
      getCurrentRefs: readRefs,
      setRefs: writeRefs,
      setError: writeError,
      onAttached: notifyAttached,
    } = captured;
    const projectPath = useProjectStore.getState().projectPath;
    if (!projectPath) return;

    const stashNow = () =>
      curTarget.kind === "chat" ? (useAgentStore.getState().chats[curTarget.chatKey]?.stashId ?? null) : null;
    let stashId = stashNow();
    let aborted = false;
    const isTargetAlive = (): boolean => {
      if (useProjectStore.getState().projectPath !== projectPath) return false;
      if (curTarget.kind === "chat") {
        if (stashId !== null && stashNow() !== stashId) return false;
        return Boolean(useAgentStore.getState().chats[curTarget.chatKey]);
      }
      if (curTarget.kind === "roleplay") {
        return Boolean(useRoleplayStore.getState().agents[curTarget.agentId]);
      }
      return mountedRef.current;
    };
    if (!isTargetAlive()) return;

    const current = readRefs();
    const keys = new Set(current.map(attachedKey));
    let images = current.filter((r) => r.kind === "image").length;
    let takenImages = 0;
    let takenTotal = 0;
    let refused = 0;
    const failures: string[] = [];

    if (rejected.length > 0) {
      const shown = rejected.slice(0, 3).join(", ");
      const names = rejected.length > 3 ? `${shown} …` : shown;
      failures.push(t("ai.chat.dropUnsupported", {
        names,
        defaultValue: "暂不支持 {{names}}（仅支持 PNG、JPEG、WebP、GIF 图片与 TXT 文本文件）",
      }));
    }

    const resolvePath = async (bytes: Uint8Array, ext: string): Promise<string> => {
      if (curTarget.kind === "chat") {
        stashId ??= useAgentStore.getState().ensureChatStash(curTarget.chatKey);
        return stashedFilePath(projectPath, stashId, bytes, ext);
      }
      if (curTarget.kind === "roleplay") {
        return roleplayStashedFilePath(projectPath, curTarget.agentId, bytes, ext);
      }
      return dropScratchFilePath(projectPath, bytes, ext);
    };

    const existingPathIfStashReady = async (bytes: Uint8Array, ext: string): Promise<string | null> => {
      if (curTarget.kind === "chat") {
        return stashId ? stashedFilePath(projectPath, stashId, bytes, ext) : null;
      }
      if (curTarget.kind === "roleplay") {
        return roleplayStashedFilePath(projectPath, curTarget.agentId, bytes, ext);
      }
      return dropScratchFilePath(projectPath, bytes, ext);
    };

    for (const { file: entry, spec } of accepted) {
      const file = entry.file;
      if (!file) continue;
      const displayName = sanitizeDropFileName(
        file.name,
        spec.kind === "image" ? `image.${spec.ext}` : "document.txt",
      );

      if (spec.kind === "text" && file.size > MAX_DROP_TEXT_BYTES) {
        failures.push(t("ai.chat.dropTextTooLarge", {
          name: displayName,
          size: (file.size / 1024 / 1024).toFixed(1),
          max: MAX_DROP_TEXT_BYTES / 1024 / 1024,
          defaultValue: "{{name}} 太大（{{size}}MB，TXT 上限 {{max}}MB）",
        }));
        continue;
      }

      let path: string;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const existingPath = await existingPathIfStashReady(bytes, spec.ext);
        if (existingPath && keys.has(`file:${existingPath}`)) continue;

        if (spec.kind === "image" && images >= MAX_MESSAGE_IMAGES) {
          refused++;
          continue;
        }
        if (!isTargetAlive()) {
          aborted = true;
          break;
        }
        path = await resolvePath(bytes, spec.ext);
        if (keys.has(`file:${path}`)) continue;
        await writeStashedFile(path, bytes);
      } catch (e) {
        failures.push(t("ai.chat.dropFailed", {
          error: e instanceof Error ? e.message : String(e),
          defaultValue: "文件没能附加：{{error}}",
        }));
        continue;
      }

      const outcome = await attachProjectFile({
        name: displayName,
        path,
        kind: spec.kind,
      });
      if (!outcome.ok) {
        failures.push(outcome.reason === "too-large"
          ? t("ai.chat.imageTooLarge", {
              defaultValue: "{{name}} 太大（{{size}}MB，上限 {{max}}MB）",
              name: displayName,
              size: outcome.sizeMb,
              max: outcome.maxMb,
            })
          : t("ai.chat.refUnreadable", { defaultValue: "读不到 {{name}}", name: displayName }));
        continue;
      }
      if (!isTargetAlive()) {
        aborted = true;
        break;
      }
      keys.add(`file:${path}`);
      if (spec.kind === "image") {
        images++;
        takenImages++;
      }
      takenTotal++;
      writeRefs((prev) => (prev.some((r) => attachedKey(r) === `file:${path}`) ? prev : [...prev, outcome.item]));
    }

    if (aborted) return;
    const stillActiveTarget = mountedRef.current
      && queueKeyFor(latestRef.current.target) === queueKeyFor(curTarget);
    if (stillActiveTarget && takenTotal > 0) notifyAttached?.();

    const lines = [
      ...(refused > 0
        ? [t("ai.chat.dropOverCap", {
            max: MAX_MESSAGE_IMAGES,
            taken: takenImages,
            refused,
            defaultValue: "一条消息最多 {{max}} 张图：收了 {{taken}} 张，{{refused}} 张没收",
          })]
        : []),
      ...failures,
    ];
    if (stillActiveTarget) writeError(lines.length > 0 ? lines.join("；") : null);
  }, [t]);

  const onDragEnter = useCallback((e: DragEvent<HTMLElement>) => {
    if (!latestRef.current.enabled || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  }, []);

  const onDragOver = useCallback((e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = latestRef.current.enabled ? "copy" : "none";
  }, []);

  const onDragLeave = useCallback((e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  }, []);

  const onDrop = useCallback((e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragging(false);
    if (!latestRef.current.enabled || !useProjectStore.getState().projectPath) return;

    const entries = snapshotDroppedEntries(e.dataTransfer);
    if (entries.length === 0) return;
    const { accepted, rejected } = partitionDroppedFiles(entries);
    const {
      target: curTarget,
      getCurrentRefs: readRefs,
      setRefs: writeRefs,
      setError: writeError,
      onAttached: notifyAttached,
    } = latestRef.current;
    const captured: CapturedDropContext = {
      target: curTarget,
      getCurrentRefs: readRefs,
      setRefs: writeRefs,
      setError: writeError,
      onAttached: notifyAttached,
    };
    enqueueDrop(captured, () => takeDropped(captured, accepted, rejected));
  }, [enqueueDrop, takeDropped]);

  return {
    dragging,
    dropping: localDroppingCount > 0,
    dropProps: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}
