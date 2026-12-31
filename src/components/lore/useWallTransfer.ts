import type { SchemaChoices } from "../../lib/profile/transferSchema";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import {
  applyLoreImport,
  exportLoreBundle,
  stageLoreImport,
  type ConflictStrategy,
  type LoreEntity,
  type StagedLoreImport,
} from "../../lib/lore";
import { baseName } from "../../lib/paths";

interface WallTransferProps {
  projectPath: string | null;
  t: ReturnType<typeof useTranslation>["t"];
  terms: ReturnType<typeof useTerms>;
  scanProject: (projectPath: string, current?: () => boolean) => Promise<void>;
}

export function useWallTransfer({
  projectPath, t, terms, scanProject,
}: WallTransferProps) {
  const [importStaged, setImportStaged] = useState<StagedLoreImport | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const handleExport = async (entries?: LoreEntity[]) => {
    if (!projectPath || transferBusy) return;
    setTransferBusy(true);
    try {
      const saved = await exportLoreBundle(projectPath, entries?.map((e) => e.dirPath), (dependencies) => {
        const shown = dependencies.slice(0, 12).map((d) =>
          `${d.source.slice(0, 180)} → ${d.target.slice(0, 180)}`).join("\n");
        return window.confirm(t("lore.transfer.dependencyWarning", {
          count: dependencies.length, details: shown,
          more: dependencies.length > 12 ? t("lore.transfer.dependenciesMore", { count: dependencies.length - 12 }) : "",
        }));
      });
      if (saved) revealItemInDir(saved).catch((e) => {
        console.error("[LoreWall] reveal exported bundle failed:", e);
        window.alert(`${t("lore.transfer.exportedTo", { path: saved })}\n${t("fileTree.revealFailed", { name: baseName(saved) })} ${e instanceof Error ? e.message : String(e)}`);
      });
    } catch (err) {
      window.alert(`${t("lore.transfer.exportFailed", { kb: terms.kb })}\n${err}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const handleImport = async () => {
    if (!projectPath || transferBusy) return;
    setTransferBusy(true);
    try {
      const staged = await stageLoreImport(projectPath);
      if (staged) setImportStaged(staged);
    } catch (err) {
      const empty = err instanceof Error && err.message === "empty-bundle";
      window.alert(empty
        ? t("lore.transfer.emptyBundle", { kb: terms.kb })
        : `${t("lore.transfer.importFailed", { kb: terms.kb })}\n${err}`);
    } finally {
      setTransferBusy(false);
    }
  };

  const handleApplyImport = async (strategy: ConflictStrategy, choices: SchemaChoices) => {
    if (!projectPath || !importStaged) return;
    try {
      const summary = await applyLoreImport(projectPath, importStaged, strategy, choices);
      await useProjectStore.getState().reloadCategoryDefinitions(projectPath);
      setImportStaged(null);
      await scanProject(projectPath);
      useLoreStore.getState().markMutated();
      let msg = t("lore.transfer.importDone", { imported: summary.imported, skipped: summary.skipped });
      if (summary.hiddenCategories.length > 0) {
        msg += `\n${t("lore.transfer.hiddenCategories", { categories: summary.hiddenCategories.join(", ") })}`;
      }
      window.alert(msg);
    } catch (err) {
      setImportStaged(null);
      await useProjectStore.getState().reloadCategoryDefinitions(projectPath);
      await scanProject(projectPath);
      useLoreStore.getState().markMutated();
      window.alert(`${t("lore.transfer.importFailed", { kb: terms.kb })}\n${err}`);
    }
  };

  return { importStaged, transferBusy, handleExport, handleImport, setImportStaged,
    handleApplyImport };
}
