import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  ChevronsDown,
  ChevronsUp,
  Loader2,
  PenLine,
  Sparkles,
  X,
} from "lucide-react";
import {
  digestStatus,
  loadDigest,
  type CollectionDigest,
  type DigestStatus,
} from "../../lib/context/collectionDigest";
import {
  emptyMembers,
  folderState,
  setFolder,
} from "../../lib/context/library";
import {
  applySpine,
  chapterTitle,
  groupVolumes,
  loadSpine,
  saveSpine,
  spineFromVolumes,
  type BookSpine,
  type Chapter,
  type Volume,
} from "../../lib/context/outline";
import { readFile } from "../../lib/fs/fileio";
import { isSamePath, toPosixPath } from "../../lib/paths";
import { useDigestStore } from "../../stores/digestStore";
import { useEditorStore } from "../../stores/editorStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { ModalShell } from "../common/ModalShell";
import { showToast } from "../common/Toast";
import styles from "./GroupToolsModal.module.css";

export type GroupToolsTab = "digest" | "spine";

interface Props {
  volumeRel: string;
  volumeName: string;
  initialTab: GroupToolsTab;
  onOpenFile: (path: string) => void;
  onClose: () => void;
}

function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [picked] = next.splice(from, 1);
  next.splice(to, 0, picked);
  return next;
}

export function GroupToolsModal({
  volumeRel,
  volumeName,
  initialTab,
  onOpenFile,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const terms = useTerms();
  const projectPath = useProjectStore((s) => s.projectPath);
  const fileTree = useProjectStore((s) => s.fileTree);
  const spineChanged = useProjectStore((s) => s.spineChanged);
  const activeFilePath = useProjectStore((s) => s.activeFilePath);
  const gen = useDigestStore((s) => s.gen);
  const genError = useDigestStore((s) => s.error);
  const genErrorVol = useDigestStore((s) => s.errorVol);
  const digestVersion = useDigestStore((s) => s.version);
  const generateForVolume = useDigestStore((s) => s.generateForVolume);
  const abortGen = useDigestStore((s) => s.abortGen);

  const [tab, setTab] = useState<GroupToolsTab>(initialTab);
  const [spine, setSpine] = useState<BookSpine | null>(null);
  const [digest, setDigest] = useState<CollectionDigest | null>(null);
  const [status, setStatus] = useState<DigestStatus>("none");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const closeRef = useRef<(() => void) | null>(null);

  const rawVolumes = useMemo(
    () => (projectPath ? groupVolumes(fileTree, projectPath) : []),
    [fileTree, projectPath],
  );
  const orderedVolumes = useMemo(
    () => applySpine(rawVolumes, spine),
    [rawVolumes, spine],
  );
  const volume: Volume | null = useMemo(
    () => orderedVolumes.find((v) => v.relPath === volumeRel) ?? null,
    [orderedVolumes, volumeRel],
  );

  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const loadedSpine = await loadSpine(projectPath);
        const vols = applySpine(groupVolumes(fileTree, projectPath), loadedSpine);
        const target = vols.find((v) => v.relPath === volumeRel);
        const loadedDigest = await loadDigest(projectPath, volumeRel);
        let computedStatus: DigestStatus = "none";
        if (target && target.chapters.length > 0) {
          const editorState = useEditorStore.getState();
          const contents: { rel: string; content: string }[] = [];
          for (const ch of target.chapters) {
            try {
              const text = isSamePath(ch.path, editorState.filePath)
                ? editorState.content
                : await readFile(ch.path);
              contents.push({ rel: ch.relPath, content: text });
            } catch {
              contents.push({ rel: ch.relPath, content: "" });
            }
            if (cancelled) return;
          }
          computedStatus = digestStatus(loadedDigest, contents);
        }
        if (!cancelled) {
          setSpine(loadedSpine);
          setDigest(loadedDigest);
          setStatus(computedStatus);
        }
      } catch (err) {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : String(err), "error");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath, fileTree, volumeRel, activeFilePath, digestVersion]);

  const members = spine?.members ?? emptyMembers();
  const membership = volume ? folderState(members, volume) : "none";
  const isGenerating = gen === volumeRel;
  const volError = genErrorVol === volumeRel ? genError : null;

  const persistSpine = async (next: BookSpine) => {
    if (!projectPath) return;
    const prev = spine;
    setSaving(true);
    setSpine(next);
    try {
      await saveSpine(projectPath, next);
      spineChanged();
    } catch (err) {
      setSpine(prev);
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const toggleGroupMember = () => {
    if (!volume) return;
    const base: BookSpine = spine ?? { version: 1, order: {}, members: emptyMembers() };
    const nextMembers = setFolder(members, volume.relPath, membership !== "all");
    const next = spineFromVolumes(orderedVolumes, { ...base, members: nextMembers });
    void persistSpine(next);
  };

  const reorderChapter = (from: number, to: number) => {
    if (!volume || from === to || to < 0 || to >= volume.chapters.length) return;
    const nextChapters = moveItem(volume.chapters, from, to);
    const next = spineFromVolumes(orderedVolumes, spine);
    next.order[volume.relPath] = nextChapters.map((c) => c.relPath);
    void persistSpine(next);
  };

  const toggleWriting = (ch: Chapter) => {
    const next = spineFromVolumes(orderedVolumes, spine);
    const st = { ...(next.status ?? {}) };
    if (st[ch.relPath] === "writing") delete st[ch.relPath];
    else st[ch.relPath] = "writing";
    next.status = st;
    void persistSpine(next);
  };

  const statusLabel = (s: DigestStatus) =>
    s === "fresh"
      ? t("library.memoFresh")
      : s === "stale"
        ? t("library.memoStale")
        : t("library.memoNone");

  const formattedUpdatedAt = useMemo(() => {
    if (!digest?.updatedAt) return "";
    const d = new Date(digest.updatedAt);
    return Number.isNaN(d.getTime()) ? digest.updatedAt : d.toLocaleString();
  }, [digest?.updatedAt]);

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      focusScopeLabel={volumeName}
      onClose={onClose}
      closeRef={closeRef}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={volumeName}
      >
        <div className={styles.head}>
          <div className={styles.headTitleWrap}>
            <span className={styles.eyebrow}>{terms.group}</span>
            <h2 className={styles.title}>{volumeName}</h2>
          </div>
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "digest"}
              className={`${styles.tab} ${tab === "digest" ? styles.tabActive : ""}`}
              onClick={() => setTab("digest")}
            >
              <Sparkles size={13} />
              <span>{t("library.digestLabel", { group: terms.group })}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "spine"}
              className={`${styles.tab} ${tab === "spine" ? styles.tabActive : ""}`}
              onClick={() => setTab("spine")}
            >
              <BookOpen size={13} />
              <span>{t("fileTree.groupSpineTab")}</span>
            </button>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => (closeRef.current ?? onClose)()}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </div>

        <div className={styles.body}>
          {loading ? (
            <div className={styles.loadingState}>
              <Loader2 size={16} className={styles.spin} />
              <span>{t("common.loading")}</span>
            </div>
          ) : !volume || volume.chapters.length === 0 ? (
            <div className={styles.empty}>
              <p>{t("fileTree.groupEmptyChapters", { group: terms.group, doc: terms.doc })}</p>
            </div>
          ) : tab === "digest" ? (
            <div className={styles.digestPane}>
              <div className={styles.statusRow}>
                <div className={styles.statusMeta}>
                  <span
                    className={`${styles.statusBadge} ${
                      status === "fresh"
                        ? styles.statusFresh
                        : status === "stale"
                          ? styles.statusStale
                          : styles.statusNone
                    }`}
                  >
                    {statusLabel(status)}
                  </span>
                  {formattedUpdatedAt && (
                    <span className={styles.timestamp}>
                      {t("fileTree.digestUpdatedAt", { time: formattedUpdatedAt })}
                    </span>
                  )}
                </div>
                {isGenerating ? (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={abortGen}
                  >
                    <Loader2 size={12} className={styles.spin} />
                    <span>{t("library.memoCancel")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={gen !== null}
                    onClick={() => void generateForVolume(volume)}
                  >
                    <Sparkles size={12} />
                    <span>
                      {status === "fresh" || status === "stale"
                        ? t("library.digestUpdate", { group: terms.group })
                        : t("library.digestGenerate", { group: terms.group })}
                    </span>
                  </button>
                )}
              </div>

              {volError && (
                <div className={styles.errorBox} role="alert">
                  {volError}
                </div>
              )}

              {digest?.summary ? (
                <div className={styles.digestSummary}>{digest.summary}</div>
              ) : (
                <div className={styles.empty}>
                  <p>{t("fileTree.digestEmptyHint", { group: terms.group, doc: terms.doc })}</p>
                </div>
              )}
            </div>
          ) : (
            <div className={styles.spinePane}>
              <div className={styles.memberRow}>
                <div className={styles.memberText}>
                  <strong>{t("fileTree.spineMemberTitle", { group: terms.group })}</strong>
                  <span>{t("fileTree.spineMemberHint", { group: terms.group, doc: terms.doc })}</span>
                </div>
                <button
                  type="button"
                  className={`${styles.memberToggle} ${membership === "all" ? styles.memberToggleOn : ""}`}
                  disabled={saving}
                  onClick={toggleGroupMember}
                >
                  {membership === "all" && <Check size={12} />}
                  <span>
                    {membership === "all"
                      ? t("fileTree.spineMemberIncluded")
                      : t("fileTree.spineMemberExcluded")}
                  </span>
                </button>
              </div>

              <div className={styles.chapterList}>
                {volume.chapters.map((ch, idx) => {
                  const isFirst = idx === 0;
                  const isLast = idx === volume.chapters.length - 1;
                  const isWriting = spine?.status?.[ch.relPath] === "writing";
                  const isActive = isSamePath(toPosixPath(ch.path), toPosixPath(activeFilePath ?? ""));
                  return (
                    <div
                      key={ch.relPath}
                      className={`${styles.chapterRow} ${isActive ? styles.chapterRowActive : ""}`}
                    >
                      <span className={styles.chapterIndex}>{idx + 1}</span>
                      <button
                        type="button"
                        className={styles.chapterName}
                        onClick={() => {
                          onOpenFile(ch.path);
                          onClose();
                        }}
                      >
                        {chapterTitle(ch)}
                      </button>
                      <button
                        type="button"
                        className={`${styles.writingChip} ${isWriting ? styles.writingChipOn : ""}`}
                        disabled={saving}
                        onClick={() => toggleWriting(ch)}
                        title={isWriting ? t("library.unmarkWriting") : t("library.markWriting")}
                      >
                        <PenLine size={11} />
                        <span>{t("library.writingBadge")}</span>
                      </button>
                      <div className={styles.moveBtns}>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={isFirst || saving}
                          title={t("library.moveTop")}
                          onClick={() => reorderChapter(idx, 0)}
                        >
                          <ChevronsUp size={13} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={isFirst || saving}
                          title={t("library.moveUp")}
                          onClick={() => reorderChapter(idx, idx - 1)}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={isLast || saving}
                          title={t("library.moveDown")}
                          onClick={() => reorderChapter(idx, idx + 1)}
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={isLast || saving}
                          title={t("library.moveBottom")}
                          onClick={() => reorderChapter(idx, volume.chapters.length - 1)}
                        >
                          <ChevronsDown size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
