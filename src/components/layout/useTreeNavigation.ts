import { useState, useEffect, useMemo, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { allRows, flattenVisible, hasOpenDir, openDirCount, rangeBetween } from "../../lib/fs/selection";
import { IS_MAC } from "../../lib/platform";
import { useProjectStore } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";

/**
 * The "add to the selection" modifier: ⌘ on macOS, Ctrl elsewhere. Ctrl is
 * deliberately *not* accepted on macOS — there it opens the context menu, and
 * a Ctrl-click that both toggled the selection and raised a menu would leave
 * the menu acting on a set the author never meant to build.
 */
export function isAdditiveClick(e: MouseEvent): boolean {
  return IS_MAC ? e.metaKey : e.ctrlKey;
}

/** 最后一条已兑现的 `projectStore.revealRequest.seq`——见 FileTree 里消费它的 effect。 */
let consumedRevealSeq = 0;

interface TreeNavigationProps {
  tree: {
    fileTree: FileNode[];
    expandedDirs: Record<string, boolean>;
    everyRow: ReturnType<typeof allRows>;
    visibleRows: ReturnType<typeof flattenVisible>;
    visiblePaths: Set<string>;
    treeRef: React.RefObject<HTMLDivElement | null>;
  };
  focus: {
    activeFilePath: string | null;
    setActiveFilePath: (path: string | null) => void;
    treeOpenedRef: React.RefObject<string | null>;
    renamingPath: string | null;
    revealPath: (path: string) => void;
    revealRequest: { path: string; seq: number; } | null;
  };
  selection: {
    selected: ReadonlySet<string>;
    setSelected: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
    setNotice: React.Dispatch<React.SetStateAction<{ text: string; undo?: () => void; } | null>>;
    t: ReturnType<typeof useTranslation>["t"];
  };
}

export function useTreeNavigation({
  tree: { fileTree, expandedDirs, everyRow, visibleRows, visiblePaths, treeRef },
  focus: { activeFilePath, setActiveFilePath, treeOpenedRef, renamingPath, revealPath,
    revealRequest },
  selection: { selected, setSelected, setNotice, t },
}: TreeNavigationProps) {
  // Where a shift-range starts. Held separately from the selection because it
  // must survive the range being redrawn: dragging a shift-click up and down
  // has to grow and shrink one span, not chain new ones off the last row.
  const [anchor, setAnchor] = useState<string | null>(null);
  // ── Selection ───────────────────────────────────────────────────────────────

  const onRowClick = (e: MouseEvent, node: FileNode) => {
    setNotice(null);
    if (e.shiftKey && anchor) {
      const range = rangeBetween(visibleRows, anchor, node.path);
      if (range.length > 0) {
        setSelected(new Set(range));
        return; // anchor stays put, so the span can be redrawn from it
      }
    }
    if (isAdditiveClick(e)) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (!next.delete(node.path)) next.add(node.path);
        return next;
      });
      setAnchor(node.path);
      return;
    }
    setSelected(new Set([node.path]));
    setAnchor(node.path);
    if (!node.is_dir) { treeOpenedRef.current = node.path; setActiveFilePath(node.path); }
  };

  const clearSelection = () => {
    setSelected(new Set());
    setAnchor(null);
  };

  // ── 全部折叠 / 全部展开 ─────────────────────────────────────────────────────

  const anyOpenDir = useMemo(() => hasOpenDir(fileTree, expandedDirs), [fileTree, expandedDirs]);
  const hasAnyFolder = useMemo(() => everyRow.some((r) => r.isDir), [everyRow]);

  /**
   * 反馈的主体是按钮，不是树（设计稿 01b §2c）。按钮翻成实底赭石就留在那里，所以
   * 「再点一次＝全部展开」在同一个位置、同一个手指；这里第二重的确认条说的是**数
   * 量**，那是树自己没法说的话。
   *
   * 选区收敛给的是半句话，不是动画：作者刚亲手按下一个「把东西藏起来」的按钮，选
   * 区变小可以预期；但删除和移动都作用于选区，所以「现在只剩 2 项」必须在按下的同
   * 一时刻、同一位置说清，否则下一次 ⌫ 就是一个惊喜。
   */
  const toggleCollapseAll = () => {
    const { collapseAllDirs, expandAllDirs, setExpandedDirs } = useProjectStore.getState();
    if (!anyOpenDir) {
      expandAllDirs();
      setNotice(null);
      return;
    }
    const prevDirs = expandedDirs;
    const prevSelected = selected;
    const groups = openDirCount(fileTree, expandedDirs);
    collapseAllDirs();
    // Only the top-level rows survive a full collapse, so the selection that
    // survives with them is exactly the part still on screen.
    const top = new Set(fileTree.map((n) => n.path));
    const kept = new Set([...selected].filter((p) => top.has(p)));
    const shrank = kept.size !== selected.size;
    if (shrank) setSelected(kept);
    setNotice({
      text: shrank
        ? `${t("fileTree.collapsedGroups", { count: groups })} · ${t("fileTree.selectionShrank", { count: kept.size })}`
        : t("fileTree.collapsedGroups", { count: groups }),
      undo: () => {
        setExpandedDirs(prevDirs);
        setSelected(prevSelected);
        setNotice(null);
      },
    });
  };

  /**
   * 定位当前文档 —— 只在当前文档**不可见**时出现在脚线左端。
   *
   * 「不可见」有两种，而它们的判据完全不同：
   *
   * 1. **被折叠掉**：行根本不在渲染出的可见行集合里。一次集合查询，下面这一行。
   * 2. **滚出视野**：行在 DOM 里，但滚动区把它推出去了。
   *
   * 第二种曾经不做，理由是「要按行测量几何，而整稿的性能保证正是不按行测量」——
   * 那个理由只对**遍历**成立。这里观察的是**一行**：当前文档那一行，一个
   * IntersectionObserver，滚动时由浏览器自己回调，主线程一次布局都不多做。
   */
  const currentHidden = !!activeFilePath
    && everyRow.some((r) => r.path === activeFilePath)
    && !visiblePaths.has(activeFilePath);
  const [currentOffscreen, setCurrentOffscreen] = useState(false);
  const currentAway = currentHidden || currentOffscreen;

  useEffect(() => {
    setCurrentOffscreen(false);
    // 折叠掉的那一支不进这里：行不存在，没有可观察的东西，而 currentHidden
    // 已经答对了。重命名中的行也一样 —— 那一刻 [data-path] 被输入框顶掉了。
    if (!activeFilePath || currentHidden) return;
    const root = treeRef.current;
    const row = root?.querySelector(`[data-path="${CSS.escape(activeFilePath)}"]`);
    if (!root || !row) return;
    const io = new IntersectionObserver(
      ([entry]) => setCurrentOffscreen(!entry.isIntersecting && entry.target.isConnected),
      { root },
    );
    io.observe(row);
    return () => io.disconnect();
    // visiblePaths / renamingPath 变了就意味着那个 DOM 节点可能已经换人：
    // 观察一个已经摘下来的节点会一直报「不相交」，而那正好是假的「滚出视野」。
  }, [activeFilePath, currentHidden, visiblePaths, renamingPath]);

  const revealCurrent = () => {
    if (activeFilePath) revealPath(activeFilePath);
  };

  // 兑现定位请求：展开已经由 store 做完，这里只剩选中与滚动。`seq` 记在模块级而
  // 不是 ref 里——树卸载（切到别的侧栏标签）再挂回来，同一条请求不该再居中一遍，
  // 而卸载期间到达的那条又必须被兑现。
  useEffect(() => {
    if (!revealRequest || revealRequest.seq <= consumedRevealSeq) return;
    consumedRevealSeq = revealRequest.seq;
    const { path } = revealRequest;
    setSelected(new Set([path]));
    setAnchor(path);
    // After the expansion has rendered — the row does not exist before it.
    const id = window.requestAnimationFrame(() => {
      treeRef.current
        ?.querySelector(`[data-path="${CSS.escape(path)}"]`)
        ?.scrollIntoView({ block: "center" });
    });
    return () => window.cancelAnimationFrame(id);
  }, [revealRequest]);

  // ── Transfers ───────────────────────────────────────────────────────────────
  return { setAnchor, clearSelection, hasAnyFolder, toggleCollapseAll, revealCurrent, anyOpenDir,
    onRowClick, currentAway };
}
