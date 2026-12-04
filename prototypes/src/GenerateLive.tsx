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
import type { LoreActivationReport } from "../../src/lib/context/loreSelect";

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
let sampleRun = 0;
const fixtureUsage = { inputTokens: 11094, outputTokens: 1866, cost: 0 };
const sampleSections = ["项目启动", "资料梳理", "范围确认", "人员分工", "阶段评审", "问题跟踪", "交付演练", "成果移交", "培训安排", "最终验收", "运行支持", "项目复盘"];
const sampleDraft = (model: string) => sampleSections.map((section, i) => {
  const detail = i % 2 === 0 ? "双方共同核对材料，确认当前阶段的交付要求和后续安排。" : "对尚未收口的问题，负责人给出明确的处理时限，并在下次例会上更新进展。";
  return `${i + 1}. ${section}\n${model}版本建议在这一阶段记录目标、负责人和验收方式。${detail}\n未解决的问题继续列入交接清单。每次变更都关联相应的材料版本，方便团队回查。`;
}).join("\n\n");
const sampleReport: LoreActivationReport = {
  budgetChars: 18000,
  usedChars: 8200,
  entities: ["项目交付", "实施团队", "验收流程", "长期维护"].map((name, index) => ({
    name,
    aliases: index === 0 ? "项目交接 · 服务实施 · Project Delivery" : "",
    dirPath: `/fixture/lore/review-${index}`,
    reason: index === 0 ? "pinned" : "auto",
    layers: [
      { kind: "core", chars: 500 },
      ...["工作范围与项目约束", "阶段节点与验收条件", "服务内容与实施方式", "材料清单与交接要求", "人员分工与沟通计划"].map((title, n) => ({
        kind: "facet" as const, file: `facet-${n}.md`, title, chars: (n + 1) * 160,
      })),
    ],
    droppedFacets: [
      { file: "legacy.md", title: "历史交付记录", reason: "no-key" },
      { file: "optional.md", title: "可选扩展服务", reason: "manual-only" },
      { file: "appendix.md", title: "附件全文", reason: "budget" },
    ],
  })),
};

function loadParallelSample() {
  fixtureTimers.forEach(clearTimeout);
  fixtureTimers = [];
  const run = ++sampleRun;
  const now = Date.now();
  const error = "模拟请求失败：模型服务暂时不可用。";
  const drafts: Draft[] = fixtureModels.map(({ id, name }, index) => ({
    id: `review-${run}-${id}`,
    index: index + 1,
    text: index === 0 ? sampleDraft(name) : "",
    usage: index === 0 ? fixtureUsage : null,
    error: index === 2 ? error : null,
    done: index !== 1,
    truncated: false,
    parallelModel: { id, name },
    agentLog: [
      { kind: "run-start", task: "rewrite", modelName: name, agentic: false, at: now - 2500 },
      ...(index === 0 ? [{ kind: "run-done" as const, ...fixtureUsage, at: now }] : []),
      ...(index === 2 ? [{ kind: "run-error" as const, message: error, at: now }] : []),
    ],
  }));
  useEditorStore.getState().setContent(fixtureContent);
  useComposerStore.getState().setPanelTask("rewrite");
  const range = { from: 0, to: fixtureContent.length };
  useAiTaskStore.getState().setSelection(fixtureContent, range);
  useAiTaskStore.setState({
    isRunning: true,
    drafts,
    activeDraftId: drafts[0].id,
    adoptedDraftId: null,
    agentLog: drafts[0].agentLog ?? [],
    loreReport: sampleReport,
    sourceFilePath: fixturePath,
    outputSourceText: fixtureContent,
    outputEditTarget: { selection: fixtureContent, range },
    outputContinueTarget: null,
  });
}

function finishParallelSample() {
  const draft = useAiTaskStore.getState().drafts.find(d => !d.done && d.id.startsWith(`review-${sampleRun}-`));
  if (!draft || !draft.parallelModel || fixtureTimers.length) return;
  const sections = sampleDraft(draft.parallelModel.name).split("\n\n");
  fixtureTimers = sections.map((_, index) => setTimeout(() => {
    const done = index === sections.length - 1;
    useAiTaskStore.setState(state => ({
      isRunning: !done,
      drafts: state.drafts.map(item => item.id === draft.id ? {
        ...item,
        text: sections.slice(0, index + 1).join("\n\n"),
        done,
        usage: done ? fixtureUsage : null,
        agentLog: done ? [...(item.agentLog ?? []), { kind: "run-done", ...fixtureUsage, at: Date.now() }] : item.agentLog,
      } : item),
      agentLog: done && state.activeDraftId === draft.id
        ? [...state.agentLog, { kind: "run-done", ...fixtureUsage, at: Date.now() }]
        : state.agentLog,
    }));
    if (done) fixtureTimers = [];
  }, index * 650));
}

useAiTaskStore.setState({
  setActiveDraft: id => useAiTaskStore.setState(state => {
    const draft = state.drafts.find(item => item.id === id);
    if (!draft) return state;
    return { activeDraftId: id, agentLog: draft.agentLog ?? [] };
  }),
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
      agentLog: [], loreReport: null,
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
    fixtureTimers = [];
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
if (new URLSearchParams(window.location.search).has("parallel")) loadParallelSample();
function Review() {
  const [narrow, setNarrow] = useState(false);
  const content = useEditorStore(state => state.content);
  const running = useAiTaskStore(state => state.isRunning);
  const hasPendingSample = useAiTaskStore(state => state.drafts.some(draft => !draft.done && draft.id.startsWith("review-")));
  return <I18nextProvider i18n={i18n}><div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
    <nav style={{ padding: 12, display: "flex", flexWrap: "wrap", gap: 16 }}>
      <span>正式生成页 · 示例数据 · 不调用模型</span>
      <button onClick={loadParallelSample}>并行书写示例</button>
      <button disabled={!hasPendingSample} onClick={finishParallelSample}>演示流式输出</button>
      <button onClick={() => setNarrow(!narrow)}>宽窄切换</button>
      <button onClick={() => applyThemeId("night", "dark")}>深色</button>
      <button onClick={() => applyThemeId("paper", "light")}>浅色</button>
      <button disabled={running} onClick={() => { useEditorStore.getState().setContent(fixtureContent); useAiTaskStore.getState().setSelection(fixtureContent, { from: 0, to: fixtureContent.length }); }}>选中示例段落</button>
      <label><input type="checkbox" onChange={event => { failLastModel = event.target.checked; }} />模拟末位模型失败</label>
      <button disabled={running} onClick={() => useAiTaskStore.setState({ isRunning: true, activeDraftId: "review", drafts: [{ id: "review", index: 1, text: "正在生成实施步骤。\n\n".repeat(100), usage: null, error: null, done: false, truncated: false }] })}>长结果与停止栏</button>
      <button onClick={() => useAiStore.setState(s => ({ models: s.models.map(m => ({ ...m, contextSize: m.contextSize === 512 ? 1048576 : 512 })) }))}>切换超限示例</button>
    </nav>
    <pre aria-label="示例文档" style={{ padding: "0 12px", maxHeight: "4em", overflowY: "auto", whiteSpace: "pre-wrap" }}>{content}</pre>
    <div style={{ flex: 1, minHeight: 0, width: narrow ? 360 : "100%", maxWidth: "100%", margin: "auto" }}><AiPanel /></div>
  </div></I18nextProvider>;
}
createRoot(document.getElementById("root")!).render(<Review />);
