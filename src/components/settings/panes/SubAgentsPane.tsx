import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAiStore } from "../../../stores/aiStore";
import {
  DELEGATE_KINDS,
  MAX_PDF_BYTES,
  MAX_PDF_FILES,
  SUBAGENT_KINDS,
  SUB_PRESETS,
  searchReadsPages,
  type DelegateKind,
  type SubAgentKind,
} from "../../../lib/agent/subagentModel";
import { canSeeImages, chatModels, conversationalModels, isAsrOnly, isTranslateOnly, pdfRouteFor, readsPdf, type Model } from "../../../lib/ai/configDb";
import { serverToolsSent } from "../../../lib/ai/serverTools";
import { upstreamDropping } from "../../../lib/ai/relayUpstream";
import {
  isAsrDiarizationDefault,
  isAsrTimestampsEnabled,
  setAsrDiarizationDefault,
  setAsrTimestampsEnabled,
} from "../../../lib/asr/flag";
import { asrIdMismatch } from "../../../lib/asr/formats";
import { WRITER_PRESET } from "../../../lib/agent/presets";
import {
  clampChunkLines,
  isTranslateLoreEnabled,
  setTranslateLoreEnabled,
  setTranslateLinesPerChunk,
  translateLinesPerChunk,
} from "../../../lib/translate/flag";
import { writePref } from "../../../lib/prefs";
import { Pane, Toggle } from "./bits";
import { Select } from "../../common/Select";
import ui from "../settingsUi.module.css";
import common from "../settingsCommon.module.css";
import css from "./SubAgents.module.css";
import { providerFor, ROUTE_LONG } from "../../../lib/ai/routes";
import { familyOf } from "../../../lib/ai/types";
import { isGroupSelection, resolveModelSelection, selectedModelGroup } from "../../../lib/ai/modelGroups";
import { modelGroupOptions } from "../../ai/modelSelectionOptions";

/**
 * Binds each specialist subagent to a model and turns it on.
 *
 * Application-scoped, like the image and memory model pickers it generalises:
 * which model can browse or read pictures is a property of what the author
 * bought, not of the project they happen to have open.
 *
 * A subagent is only ever a *pair* — the specialist and the model running it —
 * and half a pair is worth nothing, so each one is one card that answers "does
 * this work?" in a glance: a status dot, the capability the model must have,
 * the switch, the binding, and the caution it has earned (设计稿 05a). What a
 * subagent *does* (its tool set, round budget, output contract) is code, not
 * configuration; see `lib/agent/subagent.ts` and docs/feature/agent/subagent-lld.md §5.2.
 */
export function SubAgentsPane() {
  const { t } = useTranslation();
  const [useLore, setUseLore] = useState(isTranslateLoreEnabled());
  /** Bumped so the 再看一次说明 button can confirm it did something. */
  const [introReset, setIntroReset] = useState(0);
  const [chunkLines, setChunkLines] = useState(translateLinesPerChunk());
  // 转写的两个产物偏好（设计稿 02f 屏 1a「产物偏好」）：每张确认卡的默认值，卡上可临时改。
  const [asrTimestamps, setAsrTimestamps] = useState(isAsrTimestampsEnabled());
  const [asrDiarization, setAsrDiarization] = useState(isAsrDiarizationDefault());
  const models = useAiStore((s) => s.models);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const providers = useAiStore((s) => s.providers);
  const subAgents = useAiStore((s) => s.subAgents);
  const setSubAgent = useAiStore((s) => s.setSubAgent);
  const activeModelId = useAiStore((s) => s.activeModelId);

  // Image models can't hold a conversation, so the conversational kinds never
  // offer them — and the imagegen kind offers nothing else: it exists to draw,
  // and binding it to a text model would be the mirror image of the mistake.
  //
  // Translation models are the third case and the one with teeth: `Sakura` is
  // a text model by type, so without `conversationalModels` it would appear in
  // every list here — and binding it to, say, longread produces no error at
  // all, just a subagent that hands back a Chinese paraphrase of its own
  // instructions (see lib/ai/configDb, and 01-execution-plan.md §1 不变量 2).
  const textCandidates = chatModels(models).filter((m) => m.enabled);
  const imageCandidates = conversationalModels(models).filter((m) => m.enabled && m.type === "image");
  const translateCandidates = models.filter((m) => m.enabled && isTranslateOnly(m));
  // Fifth case, translate's twin: only a row declared a transcription model
  // (its endpoint takes an audio URL, not messages).
  const asrCandidates = models.filter((m) => m.enabled && isAsrOnly(m));
  // The writer is the fourth case, and the only one defined by exclusion: any
  // text model can write, so there is no capability to require — the list is
  // narrowed by what provably *cannot*. `video` is already out of
  // `textCandidates` (`chatModels` drops it with `image`); the writer filter
  // below still names it so it states the run-time check (subAgentModel) in
  // full rather than leaning on the list it happens to start from.
  // `vision` is refused too: a picture specialist is a poor prose writer, and
  // the run-time check (subAgentModel) says the same.
  const proseCandidates = textCandidates.filter(
    (m) => m.type === "text" || m.type === "multimodal",
  );
  // Everything conversational can be tried, but the specialists are what this
  // kind is for — list them first so the obvious binding is the first one.
  const visionCandidates = [
    ...textCandidates.filter((m) => m.type === "vision"),
    ...textCandidates.filter((m) => m.type !== "vision"),
  ];
  const candidatesFor = (kind: SubAgentKind): Model[] =>
    kind === "imagegen" ? imageCandidates
    : kind === "translate" ? translateCandidates
    : kind === "asr" ? asrCandidates
    : kind === "writer" ? proseCandidates
    : kind === "vision" ? visionCandidates
    : textCandidates;

  /**
   * Why a bound model can't do this job, if it can't.
   *
   * Surfaced here as well as refused at run time (lib/agent/subagent): by the
   * time the run reports it, the author has waited through a round trip to be
   * told something this screen already knew. An enabled kind with nothing
   * resolvable bound is the same failure a step earlier — including a binding
   * that has gone stale because the model was disabled or retyped.
   */
  const warningFor = (kind: SubAgentKind, model: Model | undefined): string | undefined => {
    if (!model) return subAgents[kind].enabled ? t("systemSettings.subagents.warnNoModel") : undefined;
    if (kind === "search" && !serverToolsSent(model, providers)?.includes("web_search")) {
      // Declared but not sent: the relay's upstream drops it, or the platform
      // has no server-side search.
      const channel = providerFor(model, providers);
      const upstream = channel && model.serverTools?.includes("web_search") ? upstreamDropping("web_search", model, channel) : undefined;
      if (upstream) return t("systemSettings.subagents.warnSearchUpstream", { upstream: t(`aiConfig.upstream.name.${upstream}`) });
      return t(model.serverTools?.includes("web_search")
        ? "systemSettings.subagents.warnSearchNotSent"
        : "systemSettings.subagents.warnNoSearch");
    }
    if (kind === "vision" && !canSeeImages(model)) {
      return t("systemSettings.subagents.warnNotMultimodal");
    }
    if (kind === "pdf" && !readsPdf(model, providerFor(model, providers))) {
      const channel = providerFor(model, providers);
      if (!channel || !model.pdfInput) return t("systemSettings.subagents.warnNoPdf");
      // Declared, but not sent: say why (the relay's upstream, or the route
      // itself), and name another route on this channel that would send it —
      // whichever the reason, so the advice doesn't depend on the route the
      // author happens to be on.
      const upstream = upstreamDropping("pdfInput", model, channel);
      const route = ROUTE_LONG[familyOf(channel.apiStandard)];
      const moveTo = pdfRouteFor(model, channel);
      const target = moveTo ? ROUTE_LONG[moveTo] : undefined;
      if (upstream) {
        const name = t(`aiConfig.upstream.name.${upstream}`);
        return target
          ? t("systemSettings.subagents.warnPdfUpstreamOtherRoute", { upstream: name, route, target })
          : t("systemSettings.subagents.warnPdfUpstream", { upstream: name });
      }
      return target
        ? t("systemSettings.subagents.warnPdfOtherRoute", { route, target })
        : t("systemSettings.subagents.warnPdfNotSent", { route });
    }
    if (kind === "imagegen" && model.type !== "image") {
      return t("systemSettings.subagents.warnNotImage");
    }
    if (kind === "translate" && !isTranslateOnly(model)) {
      return t("systemSettings.subagents.warnNotTranslate");
    }
    if (kind === "asr" && !isAsrOnly(model)) {
      return t("systemSettings.subagents.warnNotAsr");
    }
    // 实测：录音文件识别接口只认 *-filetrans 的 id（别的一律 400「url error」），
    // 同步接口只认 qwen3-asr-flash 系列（别的答「format is empty」）——按模型行选的
    // 接口判，在这里就说，别等作者付费那一步再被平台拒（lib/asr/conn.ts）。
    if (kind === "asr") {
      const mismatch = asrIdMismatch(model.asrFormat ?? "dashscope-filetrans", model.modelId);
      if (mismatch === "not-filetrans") return t("systemSettings.subagents.warnAsrNotFiletrans", { id: model.modelId });
      if (mismatch === "not-sync") return t("systemSettings.subagents.warnAsrNotSync", { id: model.modelId });
    }
    return undefined;
  };

  /** The preset's own numbers, so this line can't drift from what runs. */
  const metaFor = (kind: SubAgentKind, model: Model | undefined): string => {
    if (kind === "imagegen") return t("systemSettings.subagents.imagegenMeta");
    if (kind === "translate") return t("systemSettings.subagents.translateMeta");
    if (kind === "asr") return t("systemSettings.subagents.asrMeta");
    // Only the round budget here. What this binding *costs* is a bigger fact
    // than a trailing note on a picker row, so it gets the line of its own
    // below — and repeating it in both places was the first thing that looked
    // wrong when the pane was rendered.
    if (kind === "writer") {
      return t("systemSettings.subagents.rounds", { n: WRITER_PRESET.maxRounds });
    }
    if (kind === "retrieval") return t("systemSettings.subagents.retrievalMeta");
    const preset = SUB_PRESETS[kind as DelegateKind];
    const parts = [
      preset.maxRounds === 1
        ? t("systemSettings.subagents.singleShot")
        : t("systemSettings.subagents.rounds", { n: preset.maxRounds }),
    ];
    if (kind === "pdf") {
      parts.push(
        t("systemSettings.subagents.pdfLimits", {
          files: MAX_PDF_FILES,
          mb: Math.round(MAX_PDF_BYTES / 1024 / 1024),
        }),
      );
    }
    if (preset.serverTools === "always") parts.push(t("systemSettings.subagents.searchAlways"));
    // Whether a pasted link can be read is the question authors actually ask
    // of this binding; the answer is the model row's 网页抓取 switch
    // (searchReadsPages), which lives in a different pane. Only said once the
    // model can search at all — otherwise the warning above is the news.
    if (kind === "search" && model && serverToolsSent(model, providers)?.includes("web_search")) {
      parts.push(t(searchReadsPages(model, providerFor(model, providers))
        ? "systemSettings.subagents.searchPages"
        : "systemSettings.subagents.searchNoPages"));
    }
    return parts.join(" · ");
  };

  /** The model the assistant itself is on — the one-click answer to an unbound writer. */
  const assistantModel = resolveModelSelection(activeModelId, proseCandidates, modelGroups)[0];
  const assistantModelName = selectedModelGroup(activeModelId, modelGroups)?.name ?? assistantModel?.name;

  const state = SUBAGENT_KINDS.map((kind) => {
    const cfg = subAgents[kind];
    const candidates = candidatesFor(kind);
    const groupCandidates = candidates.filter((model) => !warningFor(kind, model));
    const model = isGroupSelection(cfg.modelId)
      ? resolveModelSelection(cfg.modelId, groupCandidates, modelGroups)[0]
      : candidates.find((m) => m.id === cfg.modelId);
    const warn = warningFor(kind, model);
    return { kind, cfg, candidates, groupCandidates, model, warn, broken: cfg.enabled && !!warn };
  });

  const enabled = state.filter((s) => s.cfg.enabled).length;
  const broken = state.filter((s) => s.broken).length;
  const summary = [
    t("systemSettings.subagents.summary", { on: enabled, total: state.length }),
    ...(broken ? [t("systemSettings.subagents.summaryAttention", { n: broken })] : []),
  ].join(" · ");

  // Three groups, and the split is the one the runtime makes: `delegate`
  // dispatches to a conversation, `imagegen`/`translate` are reached as tools,
  // and the writer is reached by nobody — it takes over the run's last round
  // (finishPolicy "handoff"), which is why it cannot sit under either heading.
  const FINISH_KINDS: SubAgentKind[] = ["writer"];
  // A fourth group, and it goes first because the order is the pipeline's:
  // retrieval runs *before* the request the other three serve. It cannot sit
  // under 直接工具 — that heading says 「助手通过工具直接调用」 and no model calls
  // this one, the app does, before any model has seen the turn.
  const RETRIEVAL_KINDS: SubAgentKind[] = ["retrieval"];
  const groups: { id: string; kinds: SubAgentKind[] }[] = [
    { id: "Retrieval", kinds: RETRIEVAL_KINDS },
    { id: "Delegate", kinds: [...DELEGATE_KINDS] },
    {
      id: "Tool",
      kinds: SUBAGENT_KINDS.filter(
        (k) => !DELEGATE_KINDS.includes(k as DelegateKind)
          && !FINISH_KINDS.includes(k)
          && !RETRIEVAL_KINDS.includes(k),
      ),
    },
    { id: "Finish", kinds: FINISH_KINDS },
  ];

  return (
    <Pane>
      <div className={ui.paneHead}>
        <div>
          <div className={css.titleLine}>
            <span className={ui.paneTitle}>{t("systemSettings.tabs.subagents")}</span>
            <span className={css.summary}>{summary}</span>
          </div>
          <div className={ui.paneSub}>{t("systemSettings.subagents.paneSub")}</div>
        </div>
      </div>

      {groups.map((group) => (
        <div key={group.id} className={css.group}>
          {/* 只有一位成员的那一组不套普通组头——见 SubAgents.module.css 的
              .finishHead。刻度线本身就是这一组和上面两组的分界。 */}
          {group.id === "Finish" ? (
            <div className={css.finishHead}>
              <span className={css.finishTick} />
              <span className={css.finishLabel}>{t("systemSettings.subagents.groupFinish")}</span>
              <span className={css.groupHint}>{t("systemSettings.subagents.groupFinishHint")}</span>
              <span className={css.finishFill} />
            </div>
          ) : (<>
            <div className={css.groupHead}>
              <span className={css.groupLabel}>{t(`systemSettings.subagents.group${group.id}`)}</span>
              <span className={css.groupHint}>{t(`systemSettings.subagents.group${group.id}Hint`)}</span>
            </div>
            <div className={css.groupRule} />
          </>)}

          <div className={css.cards}>
            {group.kinds.map((kind) => {
              const { cfg, candidates, groupCandidates, model, warn, broken: bad } = state.find((s) => s.kind === kind)!;
              const name = t(`systemSettings.subagents.${kind}`);
              const status = !cfg.enabled
                ? t("systemSettings.subagents.statusOff")
                : bad
                  ? t("systemSettings.subagents.statusAttention")
                  : t("systemSettings.subagents.statusReady");
              return (
                <div key={kind} className={`${css.card} ${bad ? css.cardWarn : ""}`}>
                  <div className={`${css.body} ${cfg.enabled ? css.bodyOn : ""}`}>
                    <div className={css.head}>
                      <span
                        className={`${css.dot} ${!cfg.enabled ? "" : bad ? css.dotWarn : css.dotReady}`}
                      />
                      <span className={css.name}>{name}</span>
                      {/* 写手没有前置条件，所以那格改成一句等宽小字而不是一个
                          芯片：空着会像漏了，写清楚反而是个卖点。 */}
                      <span className={kind === "writer" ? css.reqPlain : css.req}>
                        {t(`systemSettings.subagents.${kind}Req`)}
                      </span>
                      <span className={css.spacer} />
                      <span
                        className={`${css.status} ${!cfg.enabled ? "" : bad ? css.statusWarn : css.statusReady}`}
                      >
                        {status}
                      </span>
                      <Toggle
                        on={cfg.enabled}
                        onChange={(next) => setSubAgent(kind, { enabled: next })}
                        label={`${t("systemSettings.subagents.enable")} ${name}`}
                      />
                    </div>

                    <div className={css.desc}>{t(`systemSettings.subagents.${kind}Sub`)}</div>

                    <div className={css.bind}>
                      <span className={css.bindLabel}>{t("systemSettings.subagents.runModel")}</span>
                      <Select
                        className={css.bindSelect}
                        value={cfg.modelId ?? ""}
                        onChange={(v) => setSubAgent(kind, { modelId: v || null })}
                        options={[
                          { value: "", label: t("systemSettings.subagents.noModel") },
                          ...modelGroupOptions(modelGroups, groupCandidates, t),
                          ...candidates.map((m) => ({ value: m.id, label: m.name })),
                        ]}
                        placeholder={isGroupSelection(cfg.modelId) ? t("ai.modelPicker.modelGroupUnavailable") : undefined}
                        ariaLabel={`${t("systemSettings.subagents.runModel")} — ${name}`}
                      />
                      <span className={css.meta}>{metaFor(kind, model)}</span>
                    </div>

                    {/* 写手多出来的两样：一条元信息行（含把一次性说明叫回来的
                        入口）和一节适用范围。别的子代理到处都生效，它只作用于
                        对话助手——不说清楚，作者会以为角色扮演也变了。 */}
                    {kind === "writer" && (<>
                      <div className={css.metaRow}>
                        <span className={css.meta}>{t("systemSettings.subagents.writerMeta")}</span>
                        <span className={css.metaSep} />
                        <span className={css.meta}>{t("systemSettings.subagents.writerCostNote")}</span>
                        <button
                          type="button"
                          className={css.metaAction}
                          onClick={() => { writePref("ai:writerIntroSeen", "0"); setIntroReset((n) => n + 1); }}
                        >
                          {introReset > 0
                            ? t("systemSettings.subagents.writerIntroReset")
                            : t("systemSettings.subagents.writerSeeIntro")}
                        </button>
                      </div>
                      <div className={css.scope}>
                        <span className={css.scopeKicker}>{t("systemSettings.subagents.writerScopeLabel")}</span>
                        <span className={css.scopeText}>{t("systemSettings.subagents.writerScope")}</span>
                      </div>
                    </>)}

                    {/* 术语表开关只属于这一张卡片，所以就长在这里，而不是把
                        "每个 kind 可以有额外控件"抽象成一个通用槽位——目前只有
                        一个 kind 需要它，抽象出来的只会是一个空框架。 */}
                    {kind === "translate" && (<>
                      <label className={css.bind}>
                        <input
                          type="checkbox"
                          checked={useLore}
                          onChange={(e) => {
                            setTranslateLoreEnabled(e.target.checked);
                            setUseLore(e.target.checked);
                          }}
                        />
                        <span className={css.desc}>{t("systemSettings.subagents.translateUseLore")}</span>
                      </label>
                      {/* 块大小：默认 50 是一台 14B/LM Studio 上的实测安全区，
                          换个部署就未必成立，所以必须可调。1 = 逐行。 */}
                      <label className={css.bind}>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={chunkLines}
                          className={`${common.input} ${css.chunkInput}`}
                          onChange={(e) => {
                            const n = clampChunkLines(e.target.value);
                            setTranslateLinesPerChunk(n);
                            setChunkLines(n);
                          }}
                        />
                        <span className={css.desc}>{t("systemSettings.subagents.translateChunk")}</span>
                      </label>
                    </>)}

                    {/* 转写的「产物偏好」（设计稿 02f 屏 1a）：这两个是**产物长什么样**
                        的偏好而不是能力开关，所以住这一行而不是实验室；它们是每张
                        确认卡的默认值，卡上改的只管那一次。两处开关长得一样是对的——
                        控制的是同一件事，层级靠标签说清。 */}
                    {kind === "asr" && (
                      <div className={css.prefs}>
                        <div className={css.prefHead}>
                          <span className={css.prefLabel}>{t("systemSettings.subagents.asrPrefs")}</span>
                          <span className={css.prefHint}>{t("systemSettings.subagents.asrPrefsHint")}</span>
                        </div>
                        {/* 两格一行、开关比启用开关小一号（36 vs 42）：两处开关长得一样是对的，
                            层级靠标签和尺寸说清，不靠长得不一样（设计稿 02f 1z 张力 4）。 */}
                        <div className={css.prefGrid}>
                          <div className={css.prefItem}>
                            <div className={css.prefBody}>
                              <div className={css.prefTitle}>
                                {t("systemSettings.subagents.asrTimestamps")}
                                <span className={css.prefMono}>[03:12]</span>
                              </div>
                              <div className={css.prefDesc}>{t("systemSettings.subagents.asrTimestampsHint")}</div>
                            </div>
                            <Toggle
                              className={css.toggleSmall}
                              on={asrTimestamps}
                              onChange={(next) => { setAsrTimestampsEnabled(next); setAsrTimestamps(next); }}
                              label={t("systemSettings.subagents.asrTimestamps")}
                            />
                          </div>
                          <div className={css.prefItem}>
                            <div className={css.prefBody}>
                              <div className={css.prefTitle}>
                                {t("systemSettings.subagents.asrDiarization")}
                                <span className={css.prefMono}>{t("systemSettings.subagents.asrDiarizationMono")}</span>
                              </div>
                              <div className={css.prefDesc}>{t("systemSettings.subagents.asrDiarizationHint")}</div>
                            </div>
                            <Toggle
                              className={css.toggleSmall}
                              on={asrDiarization}
                              onChange={(next) => { setAsrDiarizationDefault(next); setAsrDiarization(next); }}
                              label={t("systemSettings.subagents.asrDiarization")}
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 写手绑空时给一条**行动**条而不是纯警告：这里有一步到位的
                      出路（借助手正在用的那个模型），而一条只说坏消息的横幅会
                      让作者去别处找答案。 */}
                  {kind === "writer" && warn && !cfg.modelId && assistantModel && activeModelId ? (
                    <div className={css.unbound}>
                      <span className={css.unboundText}>
                        {t("systemSettings.subagents.writerUnbound")}
                      </span>
                      <button
                        type="button"
                        className={css.unboundAction}
                        onClick={() => setSubAgent("writer", { modelId: activeModelId })}
                      >
                        {t("systemSettings.subagents.writerUseAssistant", { model: assistantModelName })}
                      </button>
                    </div>
                  ) : warn && (
                    <div className={css.warn}>
                      <AlertTriangle size={13} className={css.warnIcon} />
                      <span>{warn}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <div className={css.foot}>{t("systemSettings.subagents.foot")}</div>
    </Pane>
  );
}
