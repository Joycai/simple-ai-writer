import { useLayoutEffect, useState } from "react";
import { useProjectStore } from "../../stores/projectStore";
import type { ProjectSession } from "../../stores/projectSession";

/** Own one proposal draft until stopped, completed or dismissed. Keep the
 * session identity from mount, including a close and reopen of the same path. */
export function reviewSlot(initial: ProjectSession, read: () => ProjectSession) {
  let active: AbortController | null = null;
  let closed = false;
  const inProject = () => {
    const state = read();
    return initial.projectPath === state.projectPath && initial.projectSession === state.projectSession;
  };
  const stop = () => {
    const prior = active;
    active = null;
    prior?.abort();
  };
  const close = () => {
    closed = true;
    stop();
  };

  return {
    stop, close, inProject,
    begin() {
      if (closed || active || !inProject()) return null;
      const controller = new AbortController();
      active = controller;
      const current = () => active === controller && !closed && inProject();
      return {
        signal: controller.signal,
        current,
        guard: <T,>(consume: (value: T) => void) => (value: T) => {
          if (current()) consume(value);
        },
        release: () => { if (active === controller) active = null; },
      };
    },
  };
}

export function useReviewSlot() {
  const [slot] = useState(() => {
    const { projectPath, projectSession } = useProjectStore.getState();
    return reviewSlot({ projectPath, projectSession }, useProjectStore.getState);
  });
  useLayoutEffect(() => {
    const unsubscribe = useProjectStore.subscribe(() => {
      if (!slot.inProject()) slot.close();
    });
    return () => {
      unsubscribe();
      slot.stop();
    };
  }, [slot]);
  return slot;
}
