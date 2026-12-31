import { useCallback, useEffect, useRef, useState } from "react";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";

export function useStoryStageActions(projectPath: string, storyId: string | undefined, sceneId: string | null) {
  const [stageBusy, setStageBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [activeTraceKey, setActiveTraceKey] = useState<{ castId: string; turnIndex: number } | null>(null);
  const [highlightTurn, setHighlightTurn] = useState<{ turn: number; nonce: number } | null>(null);

  const clearSelection = () => {
    setActiveTraceKey(null);
    setHighlightTurn(null);
  };
  const jumpToTurn = useCallback((turn: number) => {
    setHighlightTurn((cur) => ({ turn, nonce: (cur?.nonce ?? 0) + 1 }));
  }, []);

  useEffect(() => {
    clearSelection();
    setActionError(null);
  }, [projectPath, storyId, sceneId]);

  // Navigation can change the current scene itself. Other actions may report
  // failures only on their originating scene, even if a new project reuses its ID.
  const runAction = (
    action: () => Promise<void>,
    mode: "scene" | "navigate" | "exclusive" = "scene",
  ) => {
    if (mode === "exclusive") {
      setStageBusy(true);
      clearSelection();
    }
    setActionError(null);
    void action().catch((e) => {
      const st = useStoryRoleplayStore.getState();
      if (!mountedRef.current || st.projectPath !== projectPath) return;
      if (mode !== "navigate" && (st.activeStory?.meta.id !== storyId || st.activeSceneId !== sceneId)) return;
      setActionError(e instanceof Error ? e.message : String(e));
    }).finally(() => {
      if (mode === "exclusive" && mountedRef.current) setStageBusy(false);
    });
  };

  return { stageBusy, actionError, activeTraceKey, setActiveTraceKey, highlightTurn, clearSelection, jumpToTurn, runAction };
}
