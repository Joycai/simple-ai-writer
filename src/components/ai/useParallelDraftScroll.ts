import { useCallback, useLayoutEffect, useRef, type UIEvent } from "react";

interface ViewedDraft {
  id: string;
  element: HTMLDivElement;
  text: string;
  running: boolean;
  following: boolean;
  height: number;
}

function atEnd(element: HTMLDivElement): boolean {
  // scrollTop can be fractional while the measured heights are rounded.
  return element.scrollHeight - element.clientHeight - element.scrollTop <= 1;
}

/** Remembers where each version was last read, within one generation batch. */
export function useParallelDraftScroll(
  draftId: string | null,
  text: string,
  running: boolean,
  batchId: string | null,
) {
  const viewport = useRef<HTMLDivElement | null>(null);
  const active = useRef({ draftId, text, running });
  const positions = useRef(new Map<string, number>());
  const previousBatch = useRef(batchId);
  const viewed = useRef<ViewedDraft | null>(null);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const draft = viewed.current;
    if (!draft || draft.element !== event.currentTarget || draft.element.clientHeight === 0) return;
    positions.current.set(draft.id, Math.max(0, draft.element.scrollTop));
    draft.following = atEnd(draft.element);
  }, []);

  const sync = useCallback(() => {
    const { draftId, text, running } = active.current;
    const element = viewport.current;
    if (!draftId || !element || !text) {
      viewed.current = null;
      return;
    }

    const height = element.clientHeight;
    const previous = viewed.current;
    const savedTop = positions.current.get(draftId);
    if (height === 0) {
      // The narrow layout can hide this scroller while text keeps arriving.
      if (previous?.id === draftId && previous.element === element) previous.height = 0;
      return;
    }

    if (previous?.id !== draftId || previous.element !== element) {
      element.scrollTop = savedTop ?? (running ? element.scrollHeight : 0);
      viewed.current = { id: draftId, element, text, running, following: atEnd(element), height };
    } else {
      if (previous.text === text && previous.running === running && previous.height === height) return;
      // The final chunk can arrive together with the completion flag.
      if ((previous.running || running) && previous.following) element.scrollTop = element.scrollHeight;
      else if (previous.height === 0 && savedTop !== undefined) element.scrollTop = savedTop;
      previous.text = text;
      previous.running = running;
      previous.height = height;
      previous.following = atEnd(element);
    }
    positions.current.set(draftId, Math.max(0, element.scrollTop));
  }, []);

  const ref = useCallback((element: HTMLDivElement | null) => {
    viewport.current = element;
    if (!element) return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      observer.disconnect();
      viewport.current = null;
    };
  }, [sync]);

  useLayoutEffect(() => {
    if (previousBatch.current !== batchId) {
      previousBatch.current = batchId;
      positions.current.clear();
      viewed.current = null;
    }
    active.current = { draftId, text, running };
    sync();
  });

  return { ref, onScroll };
}
