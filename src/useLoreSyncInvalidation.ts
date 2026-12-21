/**
 * Forwards local knowledge-base mutations to `syncStore.notifyLocalChange`
 * without introducing import cycles between `loreStore`/`projectStore` and
 * `syncStore`.
 *
 * Only listens to:
 *   1. `loreStore.mutationSeq` — incremented on actual writes (never on
 *      read-only scans or pulls);
 *   2. `projectStore.customCategories` / `categoryExtensions` changes while
 *      the same project stays open (schema edits are part of sync).
 */
import { useEffect } from "react";
import { useLoreStore } from "./stores/loreStore";
import { useProjectStore } from "./stores/projectStore";
import { useSyncStore } from "./stores/syncStore";

export function useLoreSyncInvalidation() {
  useEffect(() => {
    let prevMutationSeq = useLoreStore.getState().mutationSeq;
    const unsubLore = useLoreStore.subscribe((state) => {
      if (state.mutationSeq === prevMutationSeq) return;
      prevMutationSeq = state.mutationSeq;
      const projectPath = useProjectStore.getState().projectPath;
      if (projectPath) useSyncStore.getState().notifyLocalChange(projectPath);
    });

    const initialProject = useProjectStore.getState();
    let prevProjectPath = initialProject.projectPath;
    let prevCustomCategories = initialProject.customCategories;
    let prevCategoryExtensions = initialProject.categoryExtensions;
    const unsubProject = useProjectStore.subscribe((state) => {
      const sameProject = state.projectPath === prevProjectPath;
      const schemaChanged =
        state.customCategories !== prevCustomCategories ||
        state.categoryExtensions !== prevCategoryExtensions;
      prevProjectPath = state.projectPath;
      prevCustomCategories = state.customCategories;
      prevCategoryExtensions = state.categoryExtensions;
      if (!sameProject || !state.projectPath || !schemaChanged) return;
      const phase = useSyncStore.getState().phase;
      if (phase === "running" || phase === "done") return;
      useSyncStore.getState().notifyLocalChange(state.projectPath);
    });

    return () => {
      unsubLore();
      unsubProject();
    };
  }, []);
}
