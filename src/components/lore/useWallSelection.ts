import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore } from "../../stores/projectStore";
import { type LoreEntity } from "../../lib/lore";
import { type AssignMode } from "./collections/CollectionAssignMenu";

interface WallSelectionProps {
  allEntities: LoreEntity[];
  hasOverlay: boolean;
  filtered: LoreEntity[];
  setAssign: React.Dispatch<React.SetStateAction<{ mode: AssignMode; anchor: { x: number; y: number; above?: boolean; }; entities: LoreEntity[]; } | null>>;
  fileIntoCollections: ReturnType<typeof useProjectStore.getState>["fileIntoCollections"];
  projectPath: string | null;
  moveToCategory: ReturnType<typeof useLoreStore.getState>["moveToCategory"];
  t: ReturnType<typeof useTranslation>["t"];
  deleteEntities: (projectPath: string, entities: readonly LoreEntity[]) => Promise<void>;
  deleteEntity: (projectPath: string, entity: LoreEntity) => Promise<void>;
}

export function useWallSelection({
  allEntities, hasOverlay, filtered, setAssign, fileIntoCollections, projectPath,
  moveToCategory, t, deleteEntities, deleteEntity,
}: WallSelectionProps) {
  const [selectMode, setSelectMode] = useState(false);
  const manualSelectRef = useRef(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  /** ⇧ 连选的锚点：上一次「非连选」点中的那一张。 */
  const anchorRef = useRef<string | null>(null);
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const selectedEntities = useMemo(
    () => allEntities.filter((e) => selected.has(e.dirPath)),
    [allEntities, selected],
  );

  const exitSelect = useCallback(() => {
    manualSelectRef.current = false;
    setSelectMode(false);
    setSelected(new Set());
    anchorRef.current = null;
  }, []);

  const toggleManualSelect = () => {
    if (selectMode) {
      exitSelect();
    } else {
      manualSelectRef.current = true;
      setSelectMode(true);
    }
  };
  useEffect(() => {
    if (!selectMode || hasOverlay) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") exitSelect(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectMode, hasOverlay, exitSelect]);

  const toggleSelect = (entity: LoreEntity, ev: React.MouseEvent) => {
    const next = new Set(selected);
    if (ev.shiftKey && anchorRef.current) {
      const order = filtered.map((e) => e.dirPath);
      const a = order.indexOf(anchorRef.current);
      const b = order.indexOf(entity.dirPath);
      if (a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i]);
        setSelected(next);
        setSelectMode(true);
        return;
      }
    }
    if (next.has(entity.dirPath)) next.delete(entity.dirPath);
    else next.add(entity.dirPath);
    anchorRef.current = entity.dirPath;
    setSelected(next);
    if (next.size === 0 && !manualSelectRef.current) {
      setSelectMode(false);
      anchorRef.current = null;
    } else {
      setSelectMode(true);
    }
  };

  const openAssign = (ev: React.MouseEvent, mode: AssignMode, entities?: LoreEntity[]) => {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    setAssign({
      mode,
      anchor: { x: r.left, y: r.top - 8, above: true },
      entities: entities ?? selectedEntities,
    });
  };

  const commitAssign = async (entities: LoreEntity[], add: string[], remove: string[]) => {
    try {
      await fileIntoCollections(entities, add, remove);
    } catch (e) {
      console.warn("[lore] filing failed:", e);
    }
  };

  const moveSelectedToCategory = async (
    category: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ moved: number; failed: number }> => {
    if (!projectPath || selectedEntities.length === 0) return { moved: 0, failed: 0 };
    const targets = selectedEntities;
    try {
      const { moves, failed } = await moveToCategory(projectPath, targets, category, onProgress);
      if (moves.length > 0) {
        const byFrom = new Map(moves.map((m) => [m.from, m.to]));
        setSelected((cur) => new Set([...cur].map((p) => byFrom.get(p) ?? p)));
        anchorRef.current = anchorRef.current
          ? (byFrom.get(anchorRef.current) ?? anchorRef.current)
          : null;
      }
      if (failed.length > 0) console.warn("[lore] category move: not moved:", failed);
      return { moved: moves.length, failed: failed.length };
    } catch (e) {
      console.warn("[lore] category move failed:", e);
      return { moved: 0, failed: targets.length };
    }
  };

  const handleBatchDelete = async () => {
    if (!projectPath || selectedEntities.length === 0) return;
    if (!window.confirm(t("lore.collections.select.deleteConfirm", { n: selectedEntities.length }))) return;
    await deleteEntities(projectPath, selectedEntities);
    exitSelect();
  };
  const onGridPointerDown = (ev: React.PointerEvent) => {
    if (ev.button !== 0) return;
    if ((ev.target as HTMLElement).closest("[data-lore-card]")) return;
    const start = { x: ev.clientX, y: ev.clientY };
    let moved = false;
    const onMove = (m: PointerEvent) => {
      if (!moved && Math.abs(m.clientX - start.x) + Math.abs(m.clientY - start.y) < 6) return;
      moved = true;
      const rect = { x0: Math.min(start.x, m.clientX), y0: Math.min(start.y, m.clientY), x1: Math.max(start.x, m.clientX), y1: Math.max(start.y, m.clientY) };
      setMarquee(rect);
      const hit = new Set<string>();
      for (const [dir, el] of cardRefs.current) {
        const b = el.getBoundingClientRect();
        if (b.right >= rect.x0 && b.left <= rect.x1 && b.bottom >= rect.y0 && b.top <= rect.y1) hit.add(dir);
      }
      setSelectMode(hit.size > 0 || manualSelectRef.current);
      setSelected(hit);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setMarquee(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleDeleteEntity = async (e: LoreEntity) => {
    if (!projectPath) return;
    if (!window.confirm(t("lore.panel.deleteConfirm", { name: e.name }))) return;
    await deleteEntity(projectPath, e);
    if (selected.has(e.dirPath)) {
      const next = new Set(selected);
      next.delete(e.dirPath);
      setSelected(next);
      if (next.size === 0 && !manualSelectRef.current) {
        setSelectMode(false);
        anchorRef.current = null;
      }
    }
  };
  return { handleDeleteEntity, selected, selectMode, toggleManualSelect, onGridPointerDown,
    toggleSelect, cardRefs, marquee, selectedEntities, setSelected, anchorRef, openAssign,
    handleBatchDelete, exitSelect, commitAssign, moveSelectedToCategory };
}
