import { usePresentationExport } from "./usePresentationExport";
import { useTranslation } from "react-i18next";
import {
  Bookmark,
  Sparkles,
  Plus,
  Camera,
  BookOpen,
  Pencil,
  FolderOpen,
  RotateCw,
  Trash2,
  FileDown,
  FileUp,
  Layers,
  Pin,
  ImageOff,
} from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useLoreStore } from "../../stores/loreStore";
import { inScope, loadPinnedLore, savePinnedLore, type LoreEntity } from "../../lib/lore";
import { type AssignMode } from "./collections/CollectionAssignMenu";
import { useAppStore } from "../../stores/appStore";
import { type NewEntryMode } from "./ai/NewEntryTabs";
import { useSyncStore } from "../../stores/syncStore";
import { type ContextMenuEntry } from "../common/ContextMenu";
import { isSamePath } from "../../lib/paths";

interface WallMenuProps {
  project: {
    projectPath: string | null;
    t: ReturnType<typeof useTranslation>["t"];
    scanProject: (projectPath: string, current?: () => boolean) => Promise<void>;
    scope: ReturnType<typeof useLoreStore.getState>["scope"];
    setPinRev: React.Dispatch<React.SetStateAction<number>>;
  };
  transfer: {
    transferBusy: boolean;
    handleExport: (entries?: LoreEntity[]) => Promise<void>;
    handleImport: () => Promise<void>;
    presentationItems: ReturnType<typeof usePresentationExport>;
  };
  entry: {
    setNewMode: React.Dispatch<React.SetStateAction<NewEntryMode | null>>;
    openDetail: (dirPath: string | null, editing?: boolean) => void;
    handleDeleteEntity: (e: LoreEntity) => Promise<void>;
    handleAvatarPick: (entity: LoreEntity) => Promise<void>;
    handleAvatarRemove: (entity: LoreEntity) => Promise<void>;
  };
  actions: {
    menu: { x: number; y: number; entity: LoreEntity | null; header?: boolean; } | null;
    setAssign: React.Dispatch<React.SetStateAction<{ mode: AssignMode; anchor: { x: number; y: number; above?: boolean; }; entities: LoreEntity[]; } | null>>;
    pinnedBookmarks: readonly string[];
    toggleBookmark: (projectPath: string, dirPath: string) => void;
  };
}

export function wallMenu({
  project: { projectPath, t, scanProject, scope, setPinRev },
  transfer: { transferBusy, handleExport, handleImport, presentationItems },
  entry: { setNewMode, openDetail, handleDeleteEntity, handleAvatarPick, handleAvatarRemove },
  actions: { menu, setAssign, pinnedBookmarks, toggleBookmark },
}: WallMenuProps) {
  const transferItems = (): ContextMenuEntry[] => {
    const disabled = !projectPath || transferBusy;
    return [
      { kind: "item", icon: <FileDown size={13} />, label: t("lore.transfer.export"),
        disabled, action: () => void handleExport() },
      { kind: "item", icon: <FileUp size={13} />, label: t("lore.transfer.import"),
        disabled, action: () => void handleImport() },
    ];
  };

  const refreshItem = (): ContextMenuEntry => ({
    kind: "item", icon: <RotateCw size={13} />, label: t("fileTree.refresh"),
    disabled: !projectPath,
    action: () => { if (projectPath) void scanProject(projectPath); },
  });

  const buildMenuItems = (m: { entity: LoreEntity | null; header?: boolean }): ContextMenuEntry[] => {
    const e = m.entity;
    if (m.header) {
      const items: ContextMenuEntry[] = [
        { kind: "item", icon: <Sparkles size={13} />, label: t("lore.newEntry.ai", { defaultValue: "AI 提取" }),
          action: () => setNewMode("ai") },
        { kind: "divider" },
        ...transferItems(),
        { kind: "divider" },
        refreshItem(),
      ];
      if (projectPath && !useSyncStore.getState().binding) {
        items.push({ kind: "divider" }, {
          kind: "item",
          label: t("sync.wBind"),
          action: () => useAppStore.getState().openProjectConfig("sync"),
        });
      }
      return items;
    }
    if (!e) {
      return [
        { kind: "item", icon: <Plus size={13} />, label: t("lore.panel.newEntry"),
          action: () => setNewMode("manual") },
        { kind: "item", icon: <Sparkles size={13} />, label: t("lore.newEntry.ai", { defaultValue: "AI 提取" }),
          action: () => setNewMode("ai") },
        { kind: "divider" },
        ...transferItems(),
        { kind: "divider" },
        refreshItem(),
      ];
    }
    return [
      { kind: "item", icon: <BookOpen size={13} />, label: t("fileTree.open"),
        action: () => openDetail(e.dirPath) },
      { kind: "item", icon: <Pencil size={13} />, label: t("lore.detail.edit", { defaultValue: "编辑" }),
        action: () => openDetail(e.dirPath, true) },
      { kind: "item", icon: <Bookmark size={13} />,
        label: pinnedBookmarks.includes(e.dirPath) ? t("writeBookmarks.unpin") : t("writeBookmarks.pinToWrite"),
        action: () => { if (projectPath) toggleBookmark(projectPath, e.dirPath); } },
      { kind: "item", icon: <FileDown size={13} />, label: t("lore.transfer.export"),
        disabled: !projectPath || transferBusy, action: () => void handleExport([e]) },
      ...presentationItems(e, transferBusy),
      { kind: "item", icon: <Camera size={13} />, label: t("lore.wall.changeAvatar", { defaultValue: "更换头像" }),
        action: () => void handleAvatarPick(e) },
      ...(e.avatarPath
        ? [{
            kind: "item" as const,
            icon: <ImageOff size={13} />,
            label: t("lore.wall.removeAvatar"),
            action: () => void handleAvatarRemove(e),
          }]
        : []),
      { kind: "divider" },
      { kind: "item", icon: <Layers size={13} />, label: t("lore.collections.assign.menuLabel"),
        action: () => setAssign({
          mode: "single",
          anchor: { x: menu?.x ?? 0, y: (menu?.y ?? 0) + 4 },
          entities: [e],
        }) },
      ...(scope !== null && !inScope(e, scope)
        ? [{
            kind: "item" as const,
            icon: <Pin size={13} />,
            label: t("lore.collections.assign.makeVisible"),
            action: () => {
              const cur = loadPinnedLore(projectPath);
              if (!cur.some((p) => isSamePath(p, e.dirPath))) savePinnedLore(projectPath, [...cur, e.dirPath]);
              setPinRev((n) => n + 1);
            },
          }]
        : []),
      { kind: "divider" },
      { kind: "item", icon: <FolderOpen size={13} />, label: t("lore.panel.showInBrowser"),
        action: () => {
          revealItemInDir(e.dirPath).catch((err) => {
            console.error("[LoreWall] reveal failed:", err);
            window.alert(`${t("fileTree.revealFailed", { name: e.name })} ${err instanceof Error ? err.message : String(err)}`);
          });
        } },
      { kind: "item", icon: <Trash2 size={13} />, label: t("lore.panel.deleteEntity"), danger: true,
        action: () => void handleDeleteEntity(e) },
    ];
  };
  return { buildMenuItems };
}
