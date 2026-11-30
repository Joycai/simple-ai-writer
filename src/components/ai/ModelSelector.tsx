/**
 * Model picker for the assistant header.
 *
 * Closed it reads as a statement of fact — provider, model, context window —
 * with the provider deliberately quiet: the author changes models far more
 * often than providers, so the model name is the thing to look at.
 *
 * Open it is a searchable list grouped by provider. Two decisions carry the
 * design: qualifiers and namespaces are lifted out of the model name (see
 * lib/ai/modelLabel) so long names never need truncating, and the current
 * selection is marked with a rule down its left edge rather than a filled bar —
 * a highlight block would out-shout the list it sits in.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Search, ShieldAlert } from "lucide-react";
import { chatModels, conversationalModels, type Model, type Provider } from "../../lib/ai/configDb";
import { useAiStore } from "../../stores/aiStore";
import { useAppStore } from "../../stores/appStore";
import { blockedModelIds, noteModelUsed, recentModelIds } from "../../lib/ai/modelHealth";
import { contextLabel, parseModelLabel, parseProviderLabel } from "../../lib/ai/modelLabel";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import { MOD_KEY } from "../../lib/platform";
import styles from "./ModelSelector.module.css";
import { activeFamily, channelEndpoints, providerFor, ROUTE_SHORT } from "../../lib/ai/routes";
import { plannedLimitsOf } from "../../lib/ai/conn";
import { hasOpenModal } from "../common/ModalShell";

/** Context size at which a model is worth surfacing under 「长上下文」. */
const LONG_CONTEXT_MIN = 128_000;

type FilterId = "all" | "recent" | "local" | "long";

const FILTERS: { id: FilterId; labelKey: string; fallback: string }[] = [
  { id: "all",    labelKey: "ai.modelPicker.filterAll",    fallback: "全部" },
  { id: "recent", labelKey: "ai.modelPicker.filterRecent", fallback: "常用" },
  { id: "local",  labelKey: "ai.modelPicker.filterLocal",  fallback: "本地" },
  { id: "long",   labelKey: "ai.modelPicker.filterLong",   fallback: "长上下文" },
];

/** A provider is "local" when its endpoint resolves to this machine. */
function isLocalProvider(provider: Provider): boolean {
  if (!provider.baseUrl) return false;
  try {
    const host = new URL(provider.baseUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host === "0.0.0.0" ||
      host.startsWith("127.") || host.endsWith(".local");
  } catch {
    return false;
  }
}

interface Row {
  model: Model;
  provider: Provider | undefined;
  /** The window the run will plan with — the author's, else the platform's (`plannedLimitsOf`). */
  contextSize: number | undefined;
}

interface ModelSelectorProps {
  /**
   * Controlled mode (the lore modals' per-task picker): selection state lives
   * with the caller and NEVER writes back to the global active model. Without
   * these the component is the assistant header's global picker, as before.
   */
  value?: string;
  onChange?: (id: string) => void;
  /** Restrict the list (e.g. multimodal-only, image models). Default: all. */
  models?: Model[];
  /**
   * What the picked model is for. `chat` (the default) keeps image / video
   * generation rows out — they can't hold a conversation. `image` is the
   * 出图 panel's picker, whose whole list is image models.
   */
  purpose?: "chat" | "image";
  disabled?: boolean;
  /** Open the popover above the trigger — for pickers sitting in a footer. */
  openUp?: boolean;
  /** Paper-surface trigger: bordered chip on --color-card, wider min-width. */
  paper?: boolean;
  /**
   * Small label inside the trigger, before the dot — for pickers that sit next
   * to another one and would otherwise be indistinguishable from it. The
   * roleplay band needs this: its picker rebinds **that agent**, permanently,
   * while the identical-looking one in the drawer header sets the app-wide
   * default. Two controls, same shape, different reach.
   */
  prefix?: string;
  /**
   * Marks this picker as "may fall back to the global model", and supplies the
   * way back. With it, an empty `value` no longer renders as 「选择模型」 —
   * it renders the **global** model plus a 跟随全局 badge, because that is what
   * an unset binding actually runs. The menu grows a 跟随全局设置 action so the
   * binding is undoable from where it was made.
   */
  onFollowGlobal?: () => void;
}

export function ModelSelector({
  value,
  onChange,
  models: modelsOverride,
  purpose = "chat",
  disabled,
  openUp,
  paper,
  prefix,
  onFollowGlobal,
}: ModelSelectorProps = {}) {
  const { t } = useTranslation();
  const { models: allModels, providers, activeModelId, setActiveModel } = useAiStore();
  const openSettings = useAppStore((s) => s.openSettings);
  const modelPickerNonce = useAppStore((s) => s.modelPickerNonce);

  // Controlled = the caller owns the selection (and the global side effects —
  // ⌘M, the "open the picker" nonce, 管理渠道 — stay with the header instance).
  const controlled = onChange !== undefined;
  /**
   * 翻译 / 转写模型在**每一个** picker 里都被排除，包括调用方自己传进来的列表；
   * 对话用途的 picker 再排除出图 / 视频模型。
   *
   * 过滤放在这里而不是八个调用点，是因为这个组件就是"挑一个模型来干活"这件
   * 事本身（见 lib/ai/configDb 的 `conversationalModels` / `chatModels`）。放到
   * 调用点去，这条不变量就变成一份每次新增 picker 都要记得抄的清单 —— 有几个知识库
   * 模态传进来的就是未经过滤的全部模型，出图模型就是这样混进对话列表的。
   */
  const models = useMemo(() => {
    const list = modelsOverride ?? allModels;
    return purpose === "image" ? conversationalModels(list) : chatModels(list);
  }, [modelsOverride, allModels, purpose]);
  /**
   * 没绑模型、但这个 picker 会回落到全局 —— 那就照实显示全局的那一个。
   * 空态（「选择模型」+ 灰点）在这里是**假话**：跑起来用的正是全局模型。
   */
  const following = controlled && onFollowGlobal !== undefined && !value;
  const selectedId = following ? activeModelId : (controlled ? (value ?? "") : activeModelId);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterId>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [popoverPosition, setPopoverPosition] = useState<CSSProperties>();

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const composition = useRef<CompositionState>({ composing: false, endedAt: -Infinity });

  // Footer menus escape the modal panel's overflow clipping via a portal.
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !openUp || !trigger) return;
    const place = () => {
      const { left, top } = trigger.getBoundingClientRect();
      const gap = 6;
      const margin = 8;
      const width = Math.min(560, window.innerWidth - 2 * margin);
      setPopoverPosition({
        left: Math.max(margin, Math.min(left, window.innerWidth - width - margin)),
        bottom: window.innerHeight - top + gap,
        maxHeight: top - gap - margin,
        width,
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, openUp]);

  // Read once per opening: both are preference-backed and must not change
  // under the author mid-scroll (a pick would reorder 常用 beneath the cursor).
  const [recent, setRecent] = useState<string[]>([]);
  const [blocked, setBlocked] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!open) return;
    setRecent(recentModelIds());
    setBlocked(blockedModelIds());
    setQuery("");
    setFilter("all");
    composition.current = { composing: false, endedAt: -Infinity };
    inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  // Someone elsewhere in the assistant asked for the picker — e.g. the failed
  // run's 换模型重试. Skips the initial render, whose nonce is the seed value.
  // Controlled instances ignore it: the nonce addresses the header picker.
  const seenNonce = useRef(modelPickerNonce);
  useEffect(() => {
    if (controlled) return;
    if (modelPickerNonce === seenNonce.current) return;
    seenNonce.current = modelPickerNonce;
    setOpen(true);
  }, [modelPickerNonce, controlled]);

  const activeModel = models.find((m) => m.id === selectedId);
  const activeProvider = activeModel
    ? providerFor(activeModel, providers)
    : undefined;

  // ── Filtering ──────────────────────────────────────────────────────────────
  const allRows: Row[] = useMemo(
    () => models.map((model) => ({
      model, provider: providerFor(model, providers), contextSize: plannedLimitsOf(model, providers).contextSize,
    })),
    [models, providers],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRows.filter(({ model, provider, contextSize }) => {
      if (filter === "recent" && !recent.includes(model.id)) return false;
      if (filter === "local" && !(provider && isLocalProvider(provider))) return false;
      if (filter === "long" && (contextSize ?? 0) < LONG_CONTEXT_MIN) return false;
      if (!q) return true;
      // Search the raw name too, so a qualifier lifted into a chip is still findable.
      return `${model.name} ${model.modelId} ${provider?.name ?? ""}`.toLowerCase().includes(q);
    });
  }, [allRows, query, filter, recent]);

  // ── Grouping by provider, in the providers' own order ──────────────────────
  // The order is the provider list's (which the author arranges in Settings →
  // 供应商与模型), not first-model-appearance order — insertion order of the
  // map below follows the model list, which is sorted by model name.
  const groups = useMemo(() => {
    const byProvider = new Map<string, { provider: Provider | undefined; rows: Row[] }>();
    for (const row of rows) {
      const key = row.provider?.id ?? "__none__";
      if (!byProvider.has(key)) byProvider.set(key, { provider: row.provider, rows: [] });
      byProvider.get(key)!.rows.push(row);
    }
    const rank = new Map(providers.map((p, i) => [p.id, i]));
    // Stable sort: providerless rows tie at Infinity and keep their order, last.
    return [...byProvider.values()].sort(
      (a, b) =>
        (rank.get(a.provider?.id ?? "") ?? Infinity) - (rank.get(b.provider?.id ?? "") ?? Infinity),
    );
  }, [rows, providers]);

  /** Flattened order, so ↑/↓ walk the list as it reads. */
  const flat = useMemo(() => groups.flatMap((g) => g.rows), [groups]);

  useEffect(() => {
    // Land on the current model when opening; clamp when filtering shrinks the list.
    const current = flat.findIndex((r) => r.model.id === selectedId);
    setActiveIndex(current >= 0 ? current : 0);
  }, [flat, selectedId]);

  // Keep the highlighted row in view during keyboard traversal.
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const choose = (model: Model) => {
    if (controlled) {
      onChange!(model.id);
    } else {
      setActiveModel(model.id);
    }
    noteModelUsed(model.id);
    setOpen(false);
    if (openUp) triggerRef.current?.focus({ preventScroll: true });
  };

  // ── Keyboard ───────────────────────────────────────────────────────────────
  // Capture phase: Escape must close this popover *without* also closing the
  // drawer, whose handler sits on window in the bubble phase (see App.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A modal may cover the drawer without unmounting its global picker.
      if (!controlled && hasOpenModal()) return;
      // ⌘M belongs to the assistant header's global picker alone — a modal's
      // controlled instance answering it too would toggle both at once.
      if (!controlled && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setOpen((v) => !v);
        return;
      }
      if (!open) return;
      if (e.key === "Escape") {
        if (imeOwnsKey(e, composition.current, performance.now())) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        if (openUp) triggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, controlled, openUp]);

  // A footer menu and its trigger live on opposite sides of the portal.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (imeOwnsKey(e.nativeEvent, composition.current, performance.now())) return;
    if (openUp && e.key === "Tab") {
      // The portal sits at the end of body. Continue tabbing from the trigger.
      const stops = popoverRef.current?.querySelectorAll("input, button:not(:disabled)");
      const edge = stops?.[e.shiftKey ? 0 : stops.length - 1];
      if (e.target !== edge) return;
      if (e.shiftKey) e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    // Focused filters and model rows keep the button's own Enter behavior.
    if (e.target !== inputRef.current) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (flat.length ? (i + 1) % flat.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (flat.length ? (i - 1 + flat.length) % flat.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = flat[activeIndex];
      if (row) choose(row.model);
    }
  };

  const triggerLabel = activeModel ? parseModelLabel(activeModel.name, activeModel.modelId) : null;
  const triggerContext = contextLabel(allRows.find((r) => r.model === activeModel)?.contextSize);
  const modKeyM = MOD_KEY === "⌘" ? "⌘M" : "Ctrl M";

  const mountPopover = (popover: ReactElement) => openUp ? createPortal(popover, document.body) : popover;

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        ref={triggerRef}
        className={`${styles.trigger} ${paper ? styles.triggerPaper : ""}`}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={activeModel ? `${activeProvider?.name ?? ""} / ${activeModel.name}` : undefined}
      >
        {prefix && <span className={styles.triggerPrefix}>{prefix}</span>}
        <span className={`${styles.dot} ${activeModel ? styles.dotOn : ""}`} />
        {activeModel ? (
          <>
            {/* Qualifiers stay out of the trigger — it is deliberately quiet;
                the full raw name lives in the button's title tooltip. */}
            {activeProvider && (
              <span className={styles.triggerProvider}>
                {parseProviderLabel(activeProvider.name).title}
              </span>
            )}
            <span className={styles.triggerSep}>/</span>
            <span className={styles.triggerModel}>{triggerLabel?.title}</span>
            {triggerContext && <span className={styles.ctxBadge}>{triggerContext}</span>}
            {following && (
              <span className={styles.followBadge}>
                {t("ai.modelPicker.following", { defaultValue: "跟随全局" })}
              </span>
            )}
          </>
        ) : (
          <span className={styles.triggerEmpty}>{t("ai.panel.selectModel")}</span>
        )}
        <span className={styles.triggerRight}>
          {!controlled && <span className={styles.shortcut}>{modKeyM}</span>}
          <ChevronDown size={13} strokeWidth={1.6} />
        </span>
      </button>

      {open && mountPopover(
        <div
          ref={popoverRef}
          style={openUp ? popoverPosition : undefined}
          className={`${styles.popover} ${openUp ? styles.popoverUp : ""}`}
          role="listbox"
          onKeyDown={onListKeyDown}
        >
          <div className={styles.searchRow}>
            <Search size={13} strokeWidth={1.7} className={styles.searchIcon} />
            <input
              ref={inputRef}
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => { composition.current.composing = true; }}
              onCompositionEnd={() => { composition.current = { composing: false, endedAt: performance.now() }; }}
              placeholder={t("ai.modelPicker.search", { defaultValue: "搜索模型…" })}
            />
            <span className={styles.searchCount}>
              {rows.length} / {models.length}
            </span>
          </div>

          <div className={styles.filterRow}>
            {FILTERS.map((f) => (
              <button
                key={f.id}
                className={`${styles.filterChip} ${filter === f.id ? styles.filterChipActive : ""}`}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {t(f.labelKey, { defaultValue: f.fallback })}
              </button>
            ))}
          </div>

          <div className={styles.list} ref={listRef}>
            {flat.length === 0 ? (
              <div className={styles.empty}>
                {models.length === 0
                  ? t("ai.panel.noProvider")
                  : t("ai.modelPicker.noMatch", { defaultValue: "没有匹配的模型" })}
              </div>
            ) : (
              groups.map((group) => {
                const local = group.provider && isLocalProvider(group.provider);
                const providerLabel = group.provider ? parseProviderLabel(group.provider.name) : null;
                return (
                  <div key={group.provider?.id ?? "__none__"} className={styles.group}>
                    <div className={styles.groupHead}>
                      <span className={styles.groupName}>
                        {providerLabel?.title ?? t("ai.modelPicker.ungrouped", { defaultValue: "其他" })}
                        {local && (
                          <span className={styles.groupTag}>
                            · {t("ai.modelPicker.localTag", { defaultValue: "本地" })}
                          </span>
                        )}
                      </span>
                      {providerLabel?.badges.map((b) => (
                        <span key={b} className={styles.groupBadge}>{b}</span>
                      ))}
                      <span className={styles.groupRule} />
                      <span className={styles.groupCount}>{group.rows.length}</span>
                    </div>
                    {group.rows.map((row) => {
                      const idx = flat.indexOf(row);
                      const label = parseModelLabel(row.model.name, row.model.modelId);
                      const ctx = contextLabel(row.contextSize);
                      const selected = row.model.id === selectedId;
                      return (
                        <button
                          key={row.model.id}
                          data-idx={idx}
                          role="option"
                          aria-selected={selected}
                          className={`${styles.item} ${selected ? styles.itemSelected : ""} ${idx === activeIndex ? styles.itemActive : ""}`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => choose(row.model)}
                        >
                          <span className={styles.itemMain}>
                            <span className={styles.itemTitleRow}>
                              <span className={styles.itemTitle}>{label.title}</span>
                              {label.badges.map((b) => (
                                <span key={b} className={styles.itemBadge}>{b}</span>
                              ))}
                              {/* 线路签 (plan §8 P4): which protocol this model's
                                  requests take, only where its channel has more
                                  than one to choose between. */}
                              {(() => {
                                const channel = providers.find((p) => p.id === row.model.providerId);
                                if (!channel || channelEndpoints(channel).length < 2) return null;
                                return (
                                  <span className={styles.itemRoute} title={t("ai.modelPicker.routeTag", { defaultValue: "这个模型走的线路" })}>
                                    {ROUTE_SHORT[activeFamily(row.model, channel)]}
                                  </span>
                                );
                              })()}
                            </span>
                            {label.subtitle && (
                              <span className={styles.itemSubtitle}>{label.subtitle}</span>
                            )}
                          </span>
                          {blocked.has(row.model.id) && (
                            <span
                              className={styles.itemWarn}
                              title={t("ai.modelPicker.safetyBlockedHint", {
                                defaultValue: "上次请求被该模型的安全过滤拦截",
                              })}
                            >
                              <ShieldAlert size={11} strokeWidth={1.8} />
                              {t("ai.modelPicker.safetyBlocked", { defaultValue: "上次被安全过滤" })}
                            </span>
                          )}
                          {ctx && <span className={styles.itemCtx}>{ctx}</span>}
                          <span className={styles.itemCheck}>
                            {selected && <Check size={13} strokeWidth={2} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>

          <div className={styles.footer}>
            <span className={styles.hint}>
              ↑↓ {t("ai.modelPicker.navSelect", { defaultValue: "选择" })}
            </span>
            <span className={styles.hint}>
              ↵ {t("ai.modelPicker.navConfirm", { defaultValue: "确认" })}
            </span>
            <span className={styles.hint}>
              esc {t("ai.modelPicker.navClose", { defaultValue: "关闭" })}
            </span>
            {/* Settings is a full-window surface — from inside a modal the jump
                would land underneath it, so only the header instance offers it. */}
            {onFollowGlobal ? (
              <button
                className={styles.manageBtn}
                disabled={following}
                onClick={() => { setOpen(false); onFollowGlobal(); }}
              >
                {t("ai.modelPicker.followGlobal", { defaultValue: "跟随全局设置" })}
              </button>
            ) : controlled ? (
              <span className={`${styles.hint} ${styles.followNote}`}>
                {t("lore.run.modelFollowsGlobal", { defaultValue: "默认跟随全局设置" })}
              </span>
            ) : (
              <button
                className={styles.manageBtn}
                onClick={() => { setOpen(false); openSettings("providers-models"); }}
              >
                {t("ai.modelPicker.manageProviders", { defaultValue: "管理渠道" })}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
