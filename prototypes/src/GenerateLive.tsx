/** Isolated entry: production layout with in-memory fixtures; no project or provider connection. */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import i18n from "../../src/i18n";
import "../../src/styles/global.css";
import { applyThemeId } from "../../src/lib/theme/scheme";
import { AiPanel } from "../../src/components/ai/AiPanel";
import { useAiStore } from "../../src/stores/aiStore";
import { useAiTaskStore, type Draft } from "../../src/stores/aiTaskStore";
import { panelDocumentOf, useComposerStore } from "../../src/stores/composerStore";
import { useAppStore } from "../../src/stores/appStore";
import { useProjectStore } from "../../src/stores/projectStore";
import { useEditorStore } from "../../src/stores/editorStore";
import { useLoreStore } from "../../src/stores/loreStore";
import { resolveWorkspace, setActiveWorkspace, BID_PROFILE, WEEKLY_PROFILE, FEEDBACK_PROFILE } from "../../src/lib/profile";

const workspace = resolveWorkspace([BID_PROFILE, WEEKLY_PROFILE, FEEDBACK_PROFILE]);
const fixturePath = "/fixture/实施方案.md";
const fixtureContent = "项目实施以客户需求为基础，分阶段交付成果。";
const fixtureModels = [
  { id: "fixture", name: "Review model", modelId: "gpt-5", contextSize: 1048576 },
  { id: "fixture-claude", name: "Claude (review)", modelId: "claude", contextSize: 200000 },
  { id: "fixture-gemini", name: "Gemini (review)", modelId: "gemini", contextSize: 1048576 },
];
setActiveWorkspace(workspace);
useProjectStore.setState({ workspace, projectPath: null, activeFilePath: fixturePath });
useEditorStore.setState({ filePath: fixturePath, content: fixtureContent, setContent: content => useEditorStore.setState({ content }) });
useAiStore.setState({
  activeModelId: "fixture",
  models: fixtureModels.map(model => ({ ...model, providerId: "fixture", type: "text", enabled: true, priceIn: 0, priceOut: 0, priceCachedIn: 0, maxOutput: 2000 })),
  providers: [{ id: "fixture", name: "Review", baseUrl: "https://invalid.invalid", apiStandard: "openai", createdAt: 0 }],
  updateModel: async model => { useAiStore.setState(state => ({ models: state.models.map(item => item.id === model.id ? model : item) })); },
});
let failLastModel = false;
let fixtureTimers: ReturnType<typeof setTimeout>[] = [];
useAiTaskStore.setState({
  runTask: async (_kind, _instruction, _length, _extras, opts) => {
    const selected = (opts?.parallelModelIds ?? []).flatMap(id => fixtureModels.filter(model => model.id === id));
    if (!selected.length) return;
    const shouldFail = failLastModel;
    const { selection, selectionRange } = useAiTaskStore.getState();
    const drafts: Draft[] = selected.map(({ id, name }, index) => ({
      id, index: index + 1, text: "", usage: null, error: null, done: false, truncated: false,
      parallelModel: { id, name },
    }));
    useAiTaskStore.setState({
      isRunning: true, drafts, activeDraftId: drafts[0].id, sourceFilePath: fixturePath, adoptedDraftId: null,
      outputSourceText: useEditorStore.getState().content,
      outputContinueTarget: opts?.parallelContinueMode ? { mode: opts.parallelContinueMode, selection, range: selectionRange } : null,
      outputEditTarget: !opts?.parallelContinueMode && selection ? { selection, range: selectionRange } : null,
    });
    fixtureTimers = drafts.map(({ id }, index) => setTimeout(() => {
      const failed = shouldFail && index === drafts.length - 1;
      useAiTaskStore.setState(state => {
        const next = state.drafts.map(draft => draft.id !== id ? draft : {
          ...draft, done: true, text: failed ? "" : `[版本 ${index + 1}] 每一阶段都有明确的验收条件。`,
          error: failed ? "模拟请求失败" : null,
        });
        return { drafts: next, isRunning: next.some(draft => !draft.done) };
      });
    }, 600 + index * 2200));
  },
  abort: () => {
    fixtureTimers.forEach(clearTimeout);
    useAiTaskStore.setState(state => ({
      isRunning: false,
      drafts: state.drafts.map(draft => draft.done ? draft : { ...draft, done: true, stopped: true }),
    }));
  },
});
useComposerStore.setState({
  panelTask: "continue",
  setPanelTask: panelTask => useComposerStore.setState({ panelTask }),
  setPanelSettings: patch => useComposerStore.setState(s => ({ panelSettings: { ...s.panelSettings, ...patch } })),
  setPanelDocument: (path, patch) => { if (path) useComposerStore.setState(s => ({ panelDocuments: { ...s.panelDocuments, [path]: { ...panelDocumentOf(s, path), ...patch } } })); },
});
useAppStore.setState({ setDraftCount: draftCount => useAppStore.setState({ draftCount }), setLoreBudgetTokens: loreBudgetTokens => useAppStore.setState({ loreBudgetTokens }) });
useLoreStore.setState({ index: { custom: ["产品介绍", "服务承诺", "客户案例"].map((name, n) => ({ id: String(n), name, category: "custom", dirPath: `/fixture/lore/${n}`, aliases: [], summary: "验收用资料", avatarPath: null, collections: [], mdFiles: ["index.md"], images: [], facets: [{ file: "index.md", title: "概要", charCount: 300, slot: null, keys: [], group: null, priority: 0, mode: "auto" as const }] })) } });
applyThemeId("paper", "light");
function Review() {
  const [narrow, setNarrow] = useState(false);
  const content = useEditorStore(state => state.content);
  const running = useAiTaskStore(state => state.isRunning);
  return <I18nextProvider i18n={i18n}><div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
    <nav style={{ padding: 12, display: "flex", gap: 16 }}>
      <span>正式生成页 · 示例数据 · 不调用模型</span>
      <button onClick={() => setNarrow(!narrow)}>宽窄切换</button>
      <button onClick={() => applyThemeId("night", "dark")}>深色</button>
      <button onClick={() => applyThemeId("paper", "light")}>浅色</button>
      <button disabled={running} onClick={() => { useEditorStore.getState().setContent(fixtureContent); useAiTaskStore.getState().setSelection(fixtureContent, { from: 0, to: fixtureContent.length }); }}>选中示例段落</button>
      <label><input type="checkbox" onChange={event => { failLastModel = event.target.checked; }} />模拟末位模型失败</label>
      <button disabled={running} onClick={() => useAiTaskStore.setState({ isRunning: true, activeDraftId: "review", drafts: [{ id: "review", index: 1, text: "正在生成实施步骤。\n\n".repeat(100), usage: null, error: null, done: false, truncated: false }] })}>长结果与停止栏</button>
      <button onClick={() => useAiStore.setState(s => ({ models: s.models.map(m => ({ ...m, contextSize: m.contextSize === 512 ? 1048576 : 512 })) }))}>切换超限示例</button>
    </nav>
    <pre aria-label="示例文档" style={{ padding: "0 12px", whiteSpace: "pre-wrap" }}>{content}</pre>
    <div style={{ flex: 1, minHeight: 0, width: narrow ? 360 : "100%", maxWidth: "100%", margin: "auto" }}><AiPanel /></div>
  </div></I18nextProvider>;
}
createRoot(document.getElementById("root")!).render(<Review />);
