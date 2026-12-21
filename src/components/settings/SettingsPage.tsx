import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, X, SlidersHorizontal, Layers, MessageSquare, Info, BarChart3,
  RefreshCw, FileType, FlaskConical, Palette, Search,
} from "lucide-react";
import { type SettingsTab, useAppStore } from "../../stores/appStore";
import { ModalErrorBoundary } from "../common/ErrorBoundary";
import { hasOpenModal } from "../common/ModalShell";
import { Badge } from "../common/Badge";
import { EmptyState } from "../common/EmptyState";
import { imeOwnsKey, useImeGuard, type CompositionState } from "../../lib/ime";
import { panelFade, overlayFadeTransition, useMotionPreset } from "../../lib/motion";
import { GeneralPane } from "./panes/GeneralPane";
import { AppearancePane } from "./panes/AppearancePane";
import { SyncPane } from "./panes/SyncPane";
import { UsagePane } from "./panes/UsagePane";
import { FeeGroupsPane } from "./panes/FeeGroupsPane";
import { ModelGroupsPane } from "./panes/ModelGroupsPane";
import { PromptsPane } from "./panes/PromptsPane";
import { ShortcutsPane } from "./panes/ShortcutsPane";
import { AboutPane } from "./panes/AboutPane";
import { ProvidersModelsPane } from "./panes/ProvidersModelsPane";
import { SubAgentsPane } from "./panes/SubAgentsPane";
import { DocFormatPane } from "./panes/DocFormatPane";
import { SemanticRetrieval } from "./panes/SemanticRetrieval";
import { McpServers } from "./panes/McpServers";
import { LabPane } from "./panes/LabPane";
import { ContextMemoryPane } from "./panes/ContextMemoryPane";
import { isDocxExportEnabled } from "../../lib/docx/flag";
import styles from "./SettingsPage.module.css";

interface Props {
  onClose: () => void;
  /** Pane to open on. Callers that mean a specific setting (e.g. the model
   *  picker's 管理供应商) pass it so the author lands where they were headed. */
  initialTab?: SettingsTab;
}

/**
 * Settings as a full-window page rather than a dialog.
 *
 * It fills everything below the TitleBar — the bar stays put because it is this
 * app's only window-drag region — and covers the icon rail, sidebar, editor and
 * AI rail. Visibility still lives in `appStore.showSettings` rather than
 * `MainView`, so `navStore.navigationBlocked()` keeps settings out of the
 * back/forward history exactly as before.
 */
type NavGroupId =
  | "general"
  | "appearance"
  | "docx-format"
  | "models"
  | "billing"
  | "prompts"
  | "extensions"
  | "sync"
  | "about";

interface SubTabMeta {
  id: SettingsTab;
  labelKey: string;
  keywords: string;
}

interface NavGroupMeta {
  id: NavGroupId;
  section: "pref" | "ai" | "data";
  icon: React.ReactNode;
  labelKey: string;
  keywords: string;
  defaultTab: SettingsTab;
  subTabs: SubTabMeta[];
  conditionalDocx?: boolean;
}

const NAV_GROUPS: NavGroupMeta[] = [
  {
    id: "general",
    section: "pref",
    icon: <SlidersHorizontal size={15} />,
    labelKey: "systemSettings.tabs.general",
    keywords: "language 语言 通用 general 界面 备份",
    defaultTab: "general",
    subTabs: [
      { id: "general", labelKey: "systemSettings.tabs.general", keywords: "language 语言 通用 general 界面 备份" },
    ],
  },
  {
    id: "appearance",
    section: "pref",
    icon: <Palette size={15} />,
    labelKey: "systemSettings.tabs.appearance",
    keywords: "theme font markdown colour color 主题 字体 排版 配色 明暗",
    defaultTab: "appearance",
    subTabs: [
      { id: "appearance", labelKey: "systemSettings.tabs.appearance", keywords: "theme font markdown colour color 主题 字体 排版 配色 明暗" },
    ],
  },
  {
    id: "docx-format",
    section: "pref",
    icon: <FileType size={15} />,
    labelKey: "systemSettings.tabs.docxFormat",
    keywords: "word docx format export 排版 格式 导出",
    defaultTab: "docx-format",
    conditionalDocx: true,
    subTabs: [
      { id: "docx-format", labelKey: "systemSettings.tabs.docxFormat", keywords: "word docx format export 排版 格式 导出" },
    ],
  },
  {
    id: "models",
    section: "ai",
    icon: <Layers size={15} />,
    labelKey: "systemSettings.tabs.modelsRouting",
    keywords: "provider api key model group fallback route subagent 渠道 模型 密钥 模型组 回退 路由 子代理",
    defaultTab: "providers-models",
    subTabs: [
      { id: "providers-models", labelKey: "systemSettings.tabs.providersModels", keywords: "provider api key model 渠道 模型 密钥" },
      { id: "model-groups", labelKey: "settings.modelGroups.title", keywords: "group fallback route 模型组 回退 路由" },
      { id: "subagents", labelKey: "systemSettings.tabs.subagents", keywords: "subagent image translate asr 子代理 翻译 转写 出图" },
    ],
  },
  {
    id: "billing",
    section: "ai",
    icon: <BarChart3 size={15} />,
    labelKey: "systemSettings.tabs.billingUsage",
    keywords: "usage token cost spend fee billing price 用量 统计 花费 计费 价格 费用",
    defaultTab: "usage",
    subTabs: [
      { id: "usage", labelKey: "systemSettings.tabs.usage", keywords: "usage token cost spend 用量 统计 花费" },
      { id: "fees", labelKey: "systemSettings.tabs.fees", keywords: "fee billing price cost 计费 价格 费用" },
    ],
  },
  {
    id: "prompts",
    section: "ai",
    icon: <MessageSquare size={15} />,
    labelKey: "systemSettings.tabs.promptsContext",
    keywords: "prompt snippet context compact image memory semantic embedding rag 提示词 片段 上下文 归纳 压缩 图片 语义 检索 向量",
    defaultTab: "context-memory",
    subTabs: [
      { id: "context-memory", labelKey: "systemSettings.tabs.contextMemory", keywords: "context compact image memory 上下文 归纳 压缩 图片" },
      { id: "prompts", labelKey: "systemSettings.tabs.prompts", keywords: "prompt snippet 提示词 片段" },
      { id: "semantic-retrieval", labelKey: "semantic.title", keywords: "semantic embedding index rag 语义 检索 向量" },
    ],
  },
  {
    id: "extensions",
    section: "ai",
    icon: <FlaskConical size={15} />,
    labelKey: "systemSettings.tabs.extensionsCenter",
    keywords: "lab beta experimental mcp server tool 实验室 测试 功能开关 服务器 工具",
    defaultTab: "lab",
    subTabs: [
      { id: "lab", labelKey: "systemSettings.tabs.lab", keywords: "lab beta experimental 实验室 测试 功能开关" },
      { id: "mcp", labelKey: "mcp.title", keywords: "mcp server tool 服务器 工具" },
    ],
  },
  {
    id: "sync",
    section: "data",
    icon: <RefreshCw size={15} />,
    labelKey: "systemSettings.tabs.sync",
    keywords: "sync backup config 同步 备份 配置",
    defaultTab: "sync",
    subTabs: [
      { id: "sync", labelKey: "systemSettings.tabs.sync", keywords: "sync backup config 同步 备份" },
    ],
  },
  {
    id: "about",
    section: "data",
    icon: <Info size={15} />,
    labelKey: "systemSettings.tabs.shortcutsAbout",
    keywords: "shortcut keybinding about version license 快捷键 按键 关于 版本 许可",
    defaultTab: "shortcuts",
    subTabs: [
      { id: "shortcuts", labelKey: "systemSettings.tabs.shortcuts", keywords: "shortcut keybinding 快捷键 按键" },
      { id: "about", labelKey: "systemSettings.tabs.about", keywords: "about version license 关于 版本 许可" },
    ],
  },
];

function groupForTab(tab: SettingsTab): NavGroupMeta {
  return NAV_GROUPS.find((g) => g.subTabs.some((s) => s.id === tab)) ?? NAV_GROUPS[0];
}

export function SettingsPage({ onClose, initialTab = "general" }: Props) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [mobileView, setMobileView] = useState<"nav" | "pane">("pane");
  const [lastSubTabByGroup, setLastSubTabByGroup] = useState<Partial<Record<NavGroupId, SettingsTab>>>(() => ({
    [groupForTab(initialTab).id]: initialTab,
  }));
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const ime = useImeGuard();
  const windowIme = useRef<CompositionState>({ composing: false, endedAt: -Infinity });
  // Beta off means the item is *absent*, not disabled — the nav below it moves
  // up, nothing greys out. State rather than a one-off read: the switch is on
  // the 实验室 pane, and the author flipping it should see this item arrive
  // (or leave) at once, not on the next open.
  const [docxOn, setDocxOn] = useState(isDocxExportEnabled());
  // 设计稿 05b: the frame the Word switch goes on, the item expands from zero
  // height and its background is dyed accent-tint, fading out within ~500ms —
  // "highlight for one beat" so the author sees *where* the switch acted.
  // Off collapses in reverse with no flash.
  const [docxFlash, setDocxFlash] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleDocxToggled = useCallback((on: boolean) => {
    setDocxOn(on);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    if (!on) { setDocxFlash(false); return; }
    setDocxFlash(true);
    flashTimer.current = setTimeout(() => setDocxFlash(false), 240);
  }, []);
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

  // A pane with its own dismissable layer (the provider/model drawer) claims
  // Escape while it is up, so one press peels off one layer.
  const escIntercept = useRef<(() => void) | null>(null);
  const setEscIntercept = useCallback((handler: (() => void) | null) => {
    escIntercept.current = handler;
  }, []);

  const pressedBackdrop = useRef(false);

  const selectTab = useCallback((tab: SettingsTab) => {
    setActiveTab(tab);
    setMobileView("pane");
    const gid = groupForTab(tab).id;
    setLastSubTabByGroup((prev) => ({ ...prev, [gid]: tab }));
  }, []);

  useEffect(() => {
    selectTab(initialTab);
  }, [initialTab, selectTab]);

  useEffect(() => {
    const start = () => { windowIme.current.composing = true; };
    const end = () => {
      windowIme.current.composing = false;
      windowIme.current.endedAt = performance.now();
    };
    window.addEventListener("compositionstart", start, true);
    window.addEventListener("compositionend", end, true);
    return () => {
      window.removeEventListener("compositionstart", start, true);
      window.removeEventListener("compositionend", end, true);
    };
  }, []);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const previous = document.activeElement;
    const focusStops = () => [...shell.querySelectorAll<HTMLElement>(
      "button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex='0']",
    )].filter((el) => el.tabIndex >= 0 && el.getClientRects().length);
    if (!shell.contains(previous)) {
      (focusStops()[0] ?? shell).focus();
    }
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || hasOpenModal() || useAppStore.getState().showCommandPalette) return;
      const current = document.activeElement;
      if (current instanceof Element && !shell.contains(current) && current.closest('[role="listbox"], [role="menu"], [role="dialog"]')) return;
      const stops = focusStops();
      const first = stops[0] ?? shell;
      const last = stops[stops.length - 1] ?? shell;
      if (!shell.contains(current) || current === shell || current === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("keydown", onTab);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (hasOpenModal() || useAppStore.getState().showCommandPalette) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setMobileView("nav");
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (imeOwnsKey(e, windowIme.current, performance.now())) return;
      e.stopPropagation();
      if (escIntercept.current) escIntercept.current();
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pageVariants = useMotionPreset(panelFade);

  const normalizedQuery = query.trim().toLowerCase();
  const subTabMatches = useCallback((sub: SubTabMeta) => {
    if (!normalizedQuery) return true;
    const hay = `${t(sub.labelKey)} ${sub.keywords}`.toLowerCase();
    return hay.includes(normalizedQuery);
  }, [normalizedQuery, t]);

  const groupMatchedTab = useCallback((group: NavGroupMeta): SettingsTab | null => {
    if (!normalizedQuery) return lastSubTabByGroup[group.id] ?? group.defaultTab;
    const matchedSub = group.subTabs.find(subTabMatches);
    if (matchedSub) return matchedSub.id;
    const groupHay = `${t(group.labelKey)} ${group.keywords}`.toLowerCase();
    return groupHay.includes(normalizedQuery) ? (lastSubTabByGroup[group.id] ?? group.defaultTab) : null;
  }, [lastSubTabByGroup, normalizedQuery, subTabMatches, t]);

  const filteredPref = useMemo(
    () => NAV_GROUPS.filter((g) => g.section === "pref" && !g.conditionalDocx && groupMatchedTab(g) !== null),
    [groupMatchedTab],
  );
  const docxGroup = useMemo(() => NAV_GROUPS.find((g) => g.conditionalDocx)!, []);
  const filteredDocx = useMemo(
    () => (docxOn && groupMatchedTab(docxGroup) !== null ? docxGroup : null),
    [docxGroup, docxOn, groupMatchedTab],
  );
  const filteredAi = useMemo(
    () => NAV_GROUPS.filter((g) => g.section === "ai" && groupMatchedTab(g) !== null),
    [groupMatchedTab],
  );
  const filteredData = useMemo(
    () => NAV_GROUPS.filter((g) => g.section === "data" && groupMatchedTab(g) !== null),
    [groupMatchedTab],
  );

  const firstMatchedId = useMemo<SettingsTab | null>(() => {
    for (const group of [filteredPref[0], filteredDocx, filteredAi[0], filteredData[0]]) {
      if (!group) continue;
      const tab = groupMatchedTab(group);
      if (tab) return tab;
    }
    return null;
  }, [filteredPref, filteredDocx, filteredAi, filteredData, groupMatchedTab]);

  const activeGroup = useMemo(() => groupForTab(activeTab), [activeTab]);

  const navBtn = (
    group: NavGroupMeta,
    extra = "",
    badge?: string,
  ) => {
    const matchedSubs = normalizedQuery && group.subTabs.length > 1
      ? group.subTabs.filter(subTabMatches)
      : [];
    return (
      <div key={group.id}>
        <button
          className={`${styles.navItem} ${activeGroup.id === group.id ? styles.navItemActive : ""} ${extra}`}
          onClick={() => {
            const target = groupMatchedTab(group) ?? group.defaultTab;
            selectTab(target);
          }}
        >
          <span className={styles.navIcon}>{group.icon}</span>
          {t(group.labelKey)}
          {badge && <Badge tone="neutral" className={styles.navBadge}>{badge}</Badge>}
        </button>
        {matchedSubs.length > 0 && (
          <div className={styles.subHitList}>
            {matchedSubs.map((sub) => (
              <button
                key={sub.id}
                type="button"
                className={`${styles.subHitBtn} ${activeTab === sub.id ? styles.subHitBtnActive : ""}`}
                onClick={() => selectTab(sub.id)}
              >
                {t(sub.labelKey)}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <motion.div
      className={styles.overlay}
      variants={pageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      // An overlay surface, not a peer view: the design system's 200ms fade,
      // not the screen-switch spring.
      transition={overlayFadeTransition}
      onMouseDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onMouseUp={(e) => {
        const hit = pressedBackdrop.current && e.target === e.currentTarget;
        pressedBackdrop.current = false;
        if (hit && !escIntercept.current && !hasOpenModal() && !useAppStore.getState().showCommandPalette) {
          onClose();
        }
      }}
    >
      <div
        ref={shellRef}
        className={styles.shell}
        data-mobile-view={mobileView}
        role="dialog"
        aria-modal="true"
        aria-label={t("systemSettings.title")}
        tabIndex={-1}
      >
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          {mobileView === "pane" && (
            <button
              type="button"
              className={styles.backBtn}
              onClick={() => setMobileView("nav")}
            >
              <ArrowLeft size={14} />
              <span>{t("systemSettings.title")}</span>
            </button>
          )}
          <span className={styles.title}>
            <span className={styles.titleMain}>{t("systemSettings.title")}</span>
            <span className={styles.titleCrumb}>
              <span className={styles.titleCrumbSep}>·</span>
              {t(activeGroup.labelKey)}
            </span>
          </span>
        </div>
        <button className={styles.closeBtn} onClick={onClose} title={t("aiConfig.hub.escToClose")}>
          <X size={16} />
        </button>
      </div>

      <div className={styles.body} data-mobile-view={mobileView}>
        <nav className={`${styles.nav} with-scrollbar`}>
          <div className={styles.navSearch}>
            <Search size={13} className={styles.navSearchIcon} aria-hidden="true" />
            <input
              ref={searchRef}
              className={styles.navSearchInput}
              value={query}
              placeholder={t("systemSettings.searchPlaceholder")}
              aria-label={t("systemSettings.searchPlaceholder")}
              {...ime.imeProps}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (ime.isComposing(e)) return;
                if (e.key === "Escape" && query && !escIntercept.current && !hasOpenModal()) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopImmediatePropagation?.();
                  setQuery("");
                } else if (e.key === "Enter" && firstMatchedId) {
                  e.preventDefault();
                  selectTab(firstMatchedId);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className={styles.navSearchClear}
                aria-label={t("systemSettings.searchClear")}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          {(filteredPref.length > 0 || filteredDocx || !normalizedQuery) && (
            <div className={styles.navGroupLabel}>{t("systemSettings.tabs.prefGroup")}</div>
          )}
          {filteredPref.map((group) => navBtn(group))}
          {normalizedQuery ? (
            filteredDocx && navBtn(filteredDocx, docxFlash ? styles.navItemFlash : "", "BETA")
          ) : (
            /* Always mounted so it can animate in and out; `inert` keeps the
               collapsed button out of the tab order. */
            <div
              className={`${styles.navCollapse} ${docxOn ? styles.navCollapseOpen : ""}`}
              inert={!docxOn}
            >
              {navBtn(docxGroup, docxFlash ? styles.navItemFlash : "", "BETA")}
            </div>
          )}

          {filteredAi.length > 0 && (
            <>
              <div className={styles.navGroupLabel}>{t("systemSettings.tabs.aiUsageGroup")}</div>
              {filteredAi.map((group) => navBtn(group))}
            </>
          )}
          {filteredData.length > 0 && (
            <>
              <div className={styles.navGroupLabel}>{t("systemSettings.tabs.dataSupportGroup")}</div>
              {filteredData.map((group) => navBtn(group))}
            </>
          )}
          {normalizedQuery && !firstMatchedId && (
            <EmptyState compact title={t("systemSettings.searchEmpty")} />
          )}
        </nav>

        {/* Narrow boundary: a crashed pane replaces only the pane, leaving the
            nav and the close button alive so the author can get out. */}
        <ModalErrorBoundary onClose={onClose}>
          <div className={styles.paneHost}>
            {activeGroup.subTabs.length > 1 && (
              <div className={styles.subTabBar} role="tablist" aria-label={t(activeGroup.labelKey)}>
                {activeGroup.subTabs.map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === sub.id}
                    className={`${styles.subTabBtn} ${activeTab === sub.id ? styles.subTabBtnActive : ""}`}
                    onClick={() => selectTab(sub.id)}
                  >
                    {t(sub.labelKey)}
                  </button>
                ))}
              </div>
            )}
            <div className={styles.paneBody}>
              {activeTab === "general" && (
                <GeneralPane onEscapeInterceptChange={setEscIntercept} />
              )}
              {activeTab === "appearance" && <AppearancePane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "docx-format" && docxOn && <DocFormatPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "providers-models" && <ProvidersModelsPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "subagents" && <SubAgentsPane />}
              {activeTab === "prompts" && <PromptsPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "fees" && <FeeGroupsPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "model-groups" && <ModelGroupsPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "usage" && <UsagePane onOpenFees={() => selectTab("fees")} />}
              {activeTab === "context-memory" && <ContextMemoryPane />}
              {activeTab === "semantic-retrieval" && <SemanticRetrieval />}
              {activeTab === "mcp" && <McpServers onLab={() => selectTab("lab")} onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "lab" && <LabPane onDocxToggled={handleDocxToggled} onNavigate={selectTab} />}
              {activeTab === "sync" && <SyncPane onEscapeInterceptChange={setEscIntercept} />}
              {activeTab === "shortcuts" && <ShortcutsPane />}
              {activeTab === "about" && <AboutPane />}
            </div>
          </div>
        </ModalErrorBoundary>
      </div>
      </div>
    </motion.div>
  );
}
