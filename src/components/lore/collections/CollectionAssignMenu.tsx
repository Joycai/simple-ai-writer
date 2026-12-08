/**
 * 归集勾选清单。两种用法共用一份：
 *
 *   single — 详情页的「改 ▾」和墙上右键的子菜单。点一下立即生效、不弹确认。
 *   batch  — 多选悬浮条上的「集合 ▾」。三态勾选（勾＝全部归入、空＝全部移出、
 *            短横＝保持部分已在的现状），点「应用」一次提交增删。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import {
  collectionViews,
  entityCollections,
  sameCollection,
  type LoreEntity,
  type LoreIndex,
} from "../../../lib/lore";
import { useImeGuard } from "../../../lib/ime";
import {
  collectAssignCommit,
  deltaOf,
  nextBatchDelta,
  rowDisplayState,
  withDelta,
  type AssignDelta,
} from "./assignState";
import styles from "./collections.module.css";

export type AssignMode = "single" | "batch";

const SEARCH_AFTER = 6;

export function CollectionAssignMenu({
  index,
  declared,
  entities,
  mode,
  anchor,
  onCommit,
  onClose,
}: {
  index: LoreIndex;
  declared: string[];
  /** 要改的条目：single 传一条，批量传选中的那些。 */
  entities: LoreEntity[];
  mode: AssignMode;
  anchor: { x: number; y: number; above?: boolean };
  /** 加入哪些集合 / 移出哪些集合。single 每次只带一个；batch 一次带入增删两列。 */
  onCommit: (add: string[], remove: string[]) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean } | null>(null);
  const [changes, setChanges] = useState<Record<string, AssignDelta>>({});
  const [pendingNew, setPendingNew] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const ime = useImeGuard();

  const total = entities.length;
  const rows = useMemo(() => {
    const views = collectionViews(index, declared);
    const list = views.map((v) => {
      const inCount = entities.filter((e) =>
        entityCollections(e).some((c) => sameCollection(c, v.name)),
      ).length;
      return { name: v.name, inCount };
    });
    for (const extra of pendingNew) {
      if (!list.some((r) => sameCollection(r.name, extra))) {
        list.push({ name: extra, inCount: 0 });
      }
    }
    return list;
  }, [index, declared, entities, pendingNew]);

  const needsFilter = rows.length > SEARCH_AFTER;
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows;
  }, [rows, query]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, anchor.x), window.innerWidth - rect.width - margin);
    const fitsBelow = anchor.y + rect.height + margin <= window.innerHeight;
    const up = Boolean(anchor.above) || !fitsBelow;
    const top = anchor.above
      ? Math.max(margin, anchor.y - rect.height)
      : fitsBelow
        ? anchor.y
        : Math.max(margin, window.innerHeight - rect.height - margin);
    setPos({ left, top, up });
  }, [anchor.x, anchor.y, anchor.above, visible.length, creating]);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (!ref.current?.contains(ev.target as Node)) onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (creating) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, creating]);

  const clickRow = (name: string, inCount: number) => {
    if (mode === "single") {
      if (inCount > 0) onCommit([], [name]);
      else onCommit([name], []);
      onClose();
      return;
    }
    setChanges((cur) => nextBatchDelta(cur, name, inCount, total));
  };

  const commitNew = () => {
    const name = draft.trim();
    if (!name) { setCreating(false); return; }
    if (mode === "single") { onCommit([name], []); onClose(); return; }
    if (!rows.some((r) => sameCollection(r.name, name))) {
      setPendingNew((cur) => [...cur, name]);
    }
    setChanges((cur) => withDelta(cur, name, "add"));
    setDraft("");
    setCreating(false);
  };

  const { add: addList, remove: removeList } = useMemo(
    () => collectAssignCommit(changes),
    [changes],
  );

  const apply = () => {
    if (addList.length === 0 && removeList.length === 0) {
      onClose();
      return;
    }
    onCommit(addList, removeList);
    onClose();
  };

  const changeHint = useMemo(() => {
    if (addList.length === 0 && removeList.length === 0) {
      return t("lore.collections.assign.batchNoChange");
    }
    const parts: string[] = [];
    if (addList.length > 0) parts.push(`+${addList.length}`);
    if (removeList.length > 0) parts.push(`-${removeList.length}`);
    return parts.join(" · ");
  }, [addList.length, removeList.length, t]);

  return createPortal(
    <div
      ref={ref}
      className={`${styles.assign} ${pos?.up ? styles.assignUp : ""}`}
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <div className={styles.assignHead}>
        <span className={styles.assignTitle}>
          {mode === "single"
            ? t("lore.collections.assign.title")
            : t("lore.collections.assign.batchTitle", { n: total })}
        </span>
        <span className={mode === "single" ? styles.assignHint : styles.assignHintMono}>
          {mode === "single"
            ? t("lore.collections.assign.hint")
            : t("lore.collections.assign.batchTriHint")}
        </span>
      </div>

      {needsFilter && (
        <div className={styles.ddSearch}>
          <Search size={12} className={styles.ddSearchIcon} strokeWidth={1.8} />
          <input
            className={styles.ddSearchInput}
            autoFocus
            value={query}
            placeholder={t("lore.collections.scope.filter")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      <div className={styles.assignList}>
        {query.trim() && visible.length === 0 && (
          <div className={styles.ddEmpty}>{t("lore.collections.menu.noMatch")}</div>
        )}
        {visible.map(({ name, inCount }) => {
          const d = mode === "batch" ? deltaOf(changes, name) : undefined;
          const { checked, indeterminate } = mode === "single"
            ? { checked: total > 0 && inCount === total, indeterminate: false }
            : rowDisplayState(d, inCount, total);

          return (
            <button
              type="button"
              key={name}
              className={styles.assignRow}
              onClick={() => clickRow(name, inCount)}
            >
              <span
                className={`${styles.check} ${checked ? styles.checkOn : indeterminate ? styles.checkSome : ""}`}
              >
                {checked ? "✓" : indeterminate ? <span className={styles.checkDash} /> : null}
              </span>
              <span className={styles.assignName} title={name}>{name}</span>
              <span style={{ flex: 1 }} />
              {mode === "batch" && (
                <span className={`${styles.assignCount} ${inCount > 0 ? styles.assignCountSome : ""}`}>
                  {inCount > 0
                    ? t("lore.collections.assign.partial", { n: inCount, total })
                    : t("lore.collections.assign.none", { total })}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {creating ? (
        <div className={styles.assignNewRow}>
          <input
            className={styles.assignNewInput}
            autoFocus
            value={draft}
            placeholder={t("lore.collections.assign.newPlaceholder")}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return;
              if (e.key === "Enter") commitNew();
              if (e.key === "Escape") {
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation();
                setCreating(false);
              }
            }}
            {...ime.imeProps}
          />
        </div>
      ) : (
        <button type="button" className={styles.assignNew} onClick={() => setCreating(true)}>
          {t("lore.collections.assign.newAndFile")}
        </button>
      )}

      {mode === "batch" && (
        <div className={styles.assignFoot}>
          <span className={styles.assignFootHint}>{changeHint}</span>
          <span style={{ flex: 1 }} />
          <button type="button" className={styles.assignApply} onClick={apply}>
            {t("lore.collections.assign.batchApply")}
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
