import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { X, SlidersHorizontal, Layers, MessageSquare, Info, BookOpen, Keyboard, BarChart3, Tags, Users,
  RefreshCw, FileType, FlaskConical, Scroll, Palette, Search, ListOrdered,
} from "lucide-react";
import { type SettingsTab } from "../../stores/appStore";
import { ModalErrorBoundary } from "../common/ErrorBoundary";
import { Badge } from "../common/Badge";
import { EmptyState } from "../common/EmptyState";
import { useImeGuard } from "../../lib/ime";
import { panelFade, overlayFadeTransition, useMotionPreset } from "../../lib/motion";
import { GeneralPane } from "./panes/GeneralPane";
import { AppearancePane } from "./panes/AppearancePane";
import { WorkspacePane } from "./panes/WorkspacePane";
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
import { readPref, writePref } from "../../lib/prefs";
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
interface NavItemMeta {
  id: SettingsTab;
  icon: React.ReactNode;
  labelKey: string;
  keywords: string;
}

const TOP_ITEMS: NavItemMeta[] = [
  { id: "general", icon: <SlidersHorizontal size={15} />, labelKey: "systemSettings.tabs.general", keywords: "language 语言 通用 general 界面 备份" },
  { id: "appearance", icon: <Palette size={15} />, labelKey: "systemSettings.tabs.appearance", keywords: "theme font markdown colour color 主题 字体 排版 配色 明暗" },
  { id: "workspace", icon: <BookOpen size={15} />, labelKey: "systemSettings.tabs.workspace", keywords: "pack profile category 能力包 分类 工作台" },
];

const DOCX_ITEM: NavItemMeta = {
  id: "docx-format",
  icon: <FileType size={15} />,
  labelKey: "systemSettings.tabs.docxFormat",
  keywords: "word docx format export 排版 格式 导出",
};

const AI_MODELS_ITEMS: NavItemMeta[] = [
  { id: "providers-models", icon: <Layers size={15} />, labelKey: "systemSettings.tabs.providersModels", keywords: "provider api key model 渠道 模型 密钥" },
  { id: "fees", icon: <Tags size={15} />, labelKey: "systemSettings.tabs.fees", keywords: "fee billing price cost 计费 价格 费用" },
  { id: "model-groups", icon: <ListOrdered size={15} />, labelKey: "settings.modelGroups.title", keywords: "group fallback route 模型组 回退 路由" },
  { id: "usage", icon: <BarChart3 size={15} />, labelKey: "systemSettings.tabs.usage", keywords: "usage token cost spend 用量 统计 花费" },
];

const AI_CAPABILITIES_ITEMS: NavItemMeta[] = [
  { id: "subagents", icon: <Users size={15} />, labelKey: "systemSettings.tabs.subagents", keywords: "subagent image translate asr 子代理 翻译 转写 出图" },
  { id: "mcp", icon: <Layers size={15} />, labelKey: "mcp.title", keywords: "mcp server tool 服务器 工具" },
  { id: "prompts", icon: <MessageSquare size={15} />, labelKey: "systemSettings.tabs.prompts", keywords: "prompt snippet 提示词 片段" },
  { id: "context-memory", icon: <Scroll size={15} />, labelKey: "systemSettings.tabs.contextMemory", keywords: "context compact image memory 上下文 归纳 压缩 图片" },
  { id: "semantic-retrieval", icon: <Search size={15} />, labelKey: "semantic.title", keywords: "semantic embedding index rag 语义 检索 向量" },
  { id: "lab", icon: <FlaskConical size={15} />, labelKey: "systemSettings.tabs.lab", keywords: "lab beta experimental 实验室 测试 功能开关" },
];

const DATA_ITEMS: NavItemMeta[] = [
  { id: "sync", icon: <RefreshCw size={15} />, labelKey: "systemSettings.tabs.sync", keywords: "sync backup config 同步 备份" },
];

const FOOTER_ITEMS: NavItemMeta[] = [
  { id: "shortcuts", icon: <Keyboard size={15} />, labelKey: "systemSettings.tabs.shortcuts", keywords: "shortcut keybinding 快捷键 按键" },
  { id: "about", icon: <Info size={15} />, labelKey: "systemSettings.tabs.about", keywords: "about version license 关于 版本 许可" },
];

export function SettingsPage({ onClose, initialTab = "general" }: Props) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const ime = useImeGuard();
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

  // 外观 moved out of 通用 (设计稿 05m). Until the author opens it once, the
  // nav item carries a 「新」 and 通用 says where it went; the first visit
  // retires both, for good — a pointer that stays is noise.
  const [appearanceSeen, setAppearanceSeen] = useState(() => readPref("app:appearanceSeen") === "1");
  useEffect(() => {
    if (activeTab !== "appearance" || appearanceSeen) return;
    writePref("app:appearanceSeen", "1");
    setAppearanceSeen(true);
  }, [activeTab, appearanceSeen]);

  // A pane with its own dismissable layer (the provider/model drawer) claims
  // Escape while it is up, so one press peels off one layer.
  const escIntercept = useRef<(() => void) | null>(null);
  const setEscIntercept = useCallback((handler: (() => void) | null) => {
    escIntercept.current = handler;
  }, []);

  const pressedBackdrop = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
        return;
      }
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (escIntercept.current) escIntercept.current();
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pageVariants = useMotionPreset(panelFade);

  const normalizedQuery = query.trim().toLowerCase();
  const matches = useCallback((item: NavItemMeta) => {
    if (!normalizedQuery) return true;
    const hay = `${t(item.labelKey)} ${item.keywords}`.toLowerCase();
    return hay.includes(normalizedQuery);
  }, [normalizedQuery, t]);

  const filteredTop = useMemo(() => TOP_ITEMS.filter(matches), [matches]);
  const filteredDocx = useMemo(() => (docxOn && matches(DOCX_ITEM) ? DOCX_ITEM : null), [docxOn, matches]);
  const filteredAiModels = useMemo(() => AI_MODELS_ITEMS.filter(matches), [matches]);
  const filteredAiCaps = useMemo(() => AI_CAPABILITIES_ITEMS.filter(matches), [matches]);
  const filteredData = useMemo(() => DATA_ITEMS.filter(matches), [matches]);
  const filteredFooter = useMemo(() => FOOTER_ITEMS.filter(matches), [matches]);

  const firstMatchedId = useMemo<SettingsTab | null>(() => {
    const first = filteredTop[0] ?? filteredDocx ?? filteredAiModels[0] ?? filteredAiCaps[0] ?? filteredData[0] ?? filteredFooter[0];
    return first?.id ?? null;
  }, [filteredTop, filteredDocx, filteredAiModels, filteredAiCaps, filteredData, filteredFooter]);

  const navBtn = (
    item: NavItemMeta,
    extra = "",
    // 行尾的成色小标。排版格式挂着 BETA（设计稿 05e 屏 1a / 05f 屏 1n）——
    // 那一项本身就是一个开关开出来的，导航里不说，作者只能在页内标题上才看见；
    // 外观挂着「新」，到作者第一次打开它为止（05m）。
    badge?: string,
  ) => (
    <button
      key={item.id}
      className={`${styles.navItem} ${activeTab === item.id ? styles.navItemActive : ""} ${extra}`}
      onClick={() => setActiveTab(item.id)}
    >
      <span className={styles.navIcon}>{item.icon}</span>
      {t(item.labelKey)}
      {badge && <Badge tone="neutral" className={styles.navBadge}>{badge}</Badge>}
    </button>
  );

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
        if (hit && !escIntercept.current) onClose();
      }}
    >
      <div
        className={styles.shell}
        role="dialog"
        aria-modal="true"
        aria-label={t("systemSettings.title")}
      >
      <div className={styles.header}>
        <span className={styles.title}>{t("systemSettings.title")}</span>
        <button className={styles.closeBtn} onClick={onClose} title={t("aiConfig.hub.escToClose")}>
          <X size={16} />
        </button>
      </div>

      <div className={styles.body}>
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
                if (e.key === "Escape" && query && !escIntercept.current) {
                  e.preventDefault();
                  e.nativeEvent.stopPropagation();
                  setQuery("");
                } else if (e.key === "Enter" && firstMatchedId) {
                  e.preventDefault();
                  setActiveTab(firstMatchedId);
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

          {filteredTop.map((item) =>
            navBtn(
              item,
              "",
              item.id === "appearance" && !appearanceSeen ? t("systemSettings.appearance.newBadge") : undefined,
            ),
          )}
          {normalizedQuery ? (
            filteredDocx && navBtn(DOCX_ITEM, docxFlash ? styles.navItemFlash : "", "BETA")
          ) : (
            /* Always mounted so it can animate in and out; `inert` keeps the
               collapsed button out of the tab order. */
            <div
              className={`${styles.navCollapse} ${docxOn ? styles.navCollapseOpen : ""}`}
              inert={!docxOn}
            >
              {navBtn(DOCX_ITEM, docxFlash ? styles.navItemFlash : "", "BETA")}
            </div>
          )}

          {filteredAiModels.length > 0 && (
            <>
              <div className={styles.navGroupLabel}>{t("systemSettings.tabs.aiModelsGroup")}</div>
              {filteredAiModels.map((item) => navBtn(item))}
            </>
          )}
          {filteredAiCaps.length > 0 && (
            <>
              <div className={styles.navGroupLabel}>{t("systemSettings.tabs.aiCapabilitiesGroup")}</div>
              {filteredAiCaps.map((item) => navBtn(item))}
            </>
          )}
          {filteredData.length > 0 && (
            <>
              <div className={styles.navGroupLabel}>{t("systemSettings.tabs.dataGroup")}</div>
              {filteredData.map((item) => navBtn(item))}
            </>
          )}
          {filteredFooter.length > 0 && (
            <>
              <div className={styles.navDivider} />
              {filteredFooter.map((item) => navBtn(item))}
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
            {activeTab === "general" && (
              <GeneralPane
                onEscapeInterceptChange={setEscIntercept}
                showMovedHint={!appearanceSeen}
                onOpenAppearance={() => setActiveTab("appearance")}
              />
            )}
            {activeTab === "appearance" && <AppearancePane />}
            {activeTab === "workspace" && <WorkspacePane />}
            {activeTab === "docx-format" && docxOn && <DocFormatPane onEscapeInterceptChange={setEscIntercept} />}
            {activeTab === "providers-models" && <ProvidersModelsPane onEscapeInterceptChange={setEscIntercept} />}
            {activeTab === "subagents" && <SubAgentsPane />}
            {activeTab === "prompts" && <PromptsPane onEscapeInterceptChange={setEscIntercept} />}
            {activeTab === "fees" && <FeeGroupsPane />}
            {activeTab === "model-groups" && <ModelGroupsPane onEscapeInterceptChange={setEscIntercept} />}
            {activeTab === "usage" && <UsagePane onOpenFees={() => setActiveTab("fees")} />}
            {activeTab === "context-memory" && <ContextMemoryPane />}
            {activeTab === "semantic-retrieval" && <SemanticRetrieval />}
            {activeTab === "mcp" && <McpServers onLab={() => setActiveTab("lab")} onEscapeInterceptChange={setEscIntercept} />}
            {activeTab === "lab" && <LabPane onDocxToggled={handleDocxToggled} onNavigate={setActiveTab} />}
            {activeTab === "sync" && <SyncPane />}
            {activeTab === "shortcuts" && <ShortcutsPane />}
            {activeTab === "about" && <AboutPane />}
          </div>
        </ModalErrorBoundary>
      </div>
      </div>
    </motion.div>
  );
}
