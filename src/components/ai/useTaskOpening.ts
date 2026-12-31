import { useEffect, useMemo, useState } from "react";
import { panelDocumentOf, useComposerStore } from "../../stores/composerStore";
import { useDocModel, useProjectStore } from "../../stores/projectStore";
import { projectRelativePath } from "../../lib/context/memory";
import { defaultTask } from "../../lib/profile";
import { BOOK_PREV_TAIL_NEAR_START_CHARS } from "../../lib/context/bookContext";
import { chapterTitle, groupVolumes, loadSpine, resolveVolumes, updateMembersOnDisk } from "../../lib/context/outline";
import { addDoc, emptyMembers, isDocMember, parentRel, setFolder } from "../../lib/context/library";
import { isSamePath } from "../../lib/paths";

interface TaskOpeningProps {
  activeFilePath: string | null;
  docs: ReturnType<typeof useDocModel>;
  task: ReturnType<typeof defaultTask>;
  content: string;
  projectPath: string | null;
  fileTree: ReturnType<typeof useProjectStore.getState>["fileTree"];
  spineRev: number;
  spineChanged: () => void;
}

export function useTaskOpening({
  activeFilePath, docs, task, content, projectPath, fileTree, spineRev, spineChanged,
}: TaskOpeningProps) {
  // ── Opening mode ──────────────────────────────────────────────────────────
  // A chapter with nothing in it has no 【近期内容】, so whatever bridge gets
  // injected is the only prose in the prompt and "continue from the end" means
  // "continue the previous chapter". Below the threshold the author decides
  // explicitly instead of discovering it in the output.
  const { openingMode, bridgePath: savedBridgePath, pickedMode } = useComposerStore(
    (s) => panelDocumentOf(s, activeFilePath),
  );
  const setPanelDocument = useComposerStore((s) => s.setPanelDocument);
  const [volumes, setVolumes] = useState<
    { name: string; chapters: { path: string; title: string }[] }[]
  >([]);

  // Whether to bridge is a question about the chapter's *age*, not about where
  // this particular continuation goes — a chapter with barely anything in it
  // has no continuity of its own yet, whichever spot you write at.
  //
  // Gated on the profile too: with no prior-document context there is nothing to
  // bridge *from*, so the control would offer a choice that changes nothing. This
  // also suppresses the spine read below, which would be a disk hit for an
  // ordering the project doesn't have.
  const wantsOpeningChoice =
    docs.priorContext &&
    // `task.continuation` rather than the `isContinue` alias declared further
    // down — this block runs before it, and duplicating the read is cheaper than
    // hoisting the whole task-derived section above the state hooks.
    !!task.continuation && content.trim().length < BOOK_PREV_TAIL_NEAR_START_CHARS;

  // The book's chapter spine, for the bridge picker. Loaded only when the
  // control can actually appear — resolveVolumes reads the outline off disk.
  useEffect(() => {
    if (!wantsOpeningChoice || !projectPath) { setVolumes([]); return; }
    let cancelled = false;
    void (async () => {
      const resolved = await resolveVolumes(projectPath, fileTree);
      if (cancelled) return;
      setVolumes(resolved.map((v) => ({
        name: v.name,
        chapters: v.chapters.map((c) => ({ path: c.path, title: chapterTitle(c) })),
      })));
    })();
    return () => { cancelled = true; };
  }, [wantsOpeningChoice, projectPath, fileTree, spineRev]);

  // 续写 finds the previous document and the 前情 only inside the library
  // (docs/feature/library-plan.md → 第四期). A chapter outside it gets neither,
  // silently — so say so where the continuation is set up, with the one-click
  // way back in. Only for a file the library could hold at all (a chapter of
  // some workspace folder — not a lore facet or an assets/ note). "excluded"
  // = its folder is in the library but this doc was taken out of it.
  const activeRel = projectPath && activeFilePath ? projectRelativePath(projectPath, activeFilePath) : null;
  const workspaceChapters = useMemo(
    () => new Set(projectPath ? groupVolumes(fileTree, projectPath).flatMap((v) => v.chapters.map((c) => c.relPath)) : []),
    [fileTree, projectPath],
  );
  const [outsideLibrary, setOutsideLibrary] = useState<null | "outside" | "excluded">(null);
  useEffect(() => {
    const applicable = !!task.continuation && docs.priorContext && !!projectPath && !!activeRel
      && workspaceChapters.has(activeRel);
    if (!applicable) { setOutsideLibrary(null); return; }
    let cancelled = false;
    void loadSpine(projectPath).then((spine) => {
      if (cancelled) return;
      const members = spine?.members ?? emptyMembers();
      if (isDocMember(members, activeRel)) setOutsideLibrary(null);
      else setOutsideLibrary(members.folders.includes(parentRel(activeRel)) ? "excluded" : "outside");
    });
    return () => { cancelled = true; };
  }, [task.continuation, docs.priorContext, projectPath, activeRel, workspaceChapters, spineRev]);
  const addActiveToLibrary = async () => {
    if (!projectPath || !activeRel) return;
    try {
      // Excluded from a folder that is in → just this doc back (the author's
      // other exclusions stand). Otherwise the folder whole — the doc's
      // neighbours are what 续写 needs to see.
      await updateMembersOnDisk(projectPath, (m) =>
        outsideLibrary === "excluded" ? addDoc(m, activeRel) : setFolder(m, parentRel(activeRel), true));
      spineChanged();
    } catch (e) {
      console.error("[ai-panel] adding the document to the library failed:", e);
    }
  };

  // Everything before this chapter in book order — bridging forward would be
  // narratively backwards, so the picker only offers what precedes it. Spans
  // volumes, which the automatic pick (same-volume only) cannot.
  const bridgeCandidates = (() => {
    const flat = volumes.flatMap((v) => v.chapters.map((c) => ({ ...c, volume: v.name })));
    const idx = flat.findIndex((c) => isSamePath(c.path, activeFilePath));
    return idx < 0 ? [] : flat.slice(0, idx);
  })();

  // Preserve a manual bridge through remounts and asynchronous spine loading.
  // If it no longer precedes this document, use the nearest valid predecessor.
  const bridgePath = bridgeCandidates.find((c) => isSamePath(c.path, savedBridgePath))?.path
    ?? bridgeCandidates[bridgeCandidates.length - 1]?.path ?? null;
  return { pickedMode, openingMode, savedBridgePath, wantsOpeningChoice, bridgePath, activeRel,
    setPanelDocument, outsideLibrary, addActiveToLibrary, bridgeCandidates, volumes };
}
