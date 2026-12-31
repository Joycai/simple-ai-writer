import type { Provider } from "../../../lib/ai/configDb";
import { RETRIEVAL_PATHS, isRerankFormat, validRetrievalPath, type RetrievalConfig } from "../../../lib/ai/retrievalConfig";
import { useTranslation } from "react-i18next";
import { useAiStore } from "../../../stores/aiStore";
import { getModelPresets } from "../../../lib/ai/modelPresets";
import { feeSummary } from "../../../lib/ai/feeGroupLabel";
import { feeGroupOptions } from "../../../lib/ai/feeGroupList";
import { costReportingPlatform, reportsCostFor } from "../../../lib/ai/reportedCost";
import { useFeeLabelWords } from "./feeWords";
import { isNanoBanana3 } from "../../../lib/ai/vertexExpress";
import { type Model } from "../../../lib/ai/configDb";
import { Field, Note, Section } from "./ModelDrawerBits";
import { Select } from "../../common/Select";
import styles from "../settingsCommon.module.css";
import s from "./ModelDrawer.module.css";
import { type ModelSectionControls } from "./modelSectionKeys";

interface ModelIdentityProps {
  controls: ModelSectionControls;
  billing: {
    feeGroups: ReturnType<typeof useAiStore.getState>["feeGroups"];
    feeWords: ReturnType<typeof useFeeLabelWords>;
  };
  identity: {
    provider: Provider | undefined;
    existing: Model | undefined;
    isComfy: boolean;
  };
  fetch: {
    handleFetch: () => Promise<void>;
    fetching: boolean;
    applyModelPreset: (id: string) => void;
    fetchedList: { id: string; name: string; }[];
    applyCalibration: (modelId: string, targetProvider?: Provider | undefined, manual?: boolean) => void;
  };
  vertex: {
    vertexExpress: boolean;
    vertexNanoUnavailable: boolean;
    vertexNanoBlocked: boolean;
    vertexModelNote: string;
  };
  search: {
    isRetrievalModel: boolean;
    retrieval: RetrievalConfig;
    setRetrieval: React.Dispatch<React.SetStateAction<RetrievalConfig>>;
  };
}

export function ModelIdentity({
  controls: { form, setForm, open, toggleSection, whyProps, inputCls },
  billing: { feeGroups, feeWords },
  identity: { provider, existing, isComfy },
  fetch: { handleFetch, fetching, applyModelPreset, fetchedList, applyCalibration },
  vertex: { vertexExpress, vertexNanoUnavailable, vertexNanoBlocked, vertexModelNote },
  search: { isRetrievalModel, retrieval, setRetrieval },
}: ModelIdentityProps) {
  const { t } = useTranslation();
  const boundFeeGroup = feeGroups.find((g) => g.id === form.feeGroupId) ?? null;
  // 上游报价（lib/ai/reportedCost）：平台报价时，账上以报价为准，组价只在某次没报时顶上；
  // 平台报价却不给这个模型报（OrcaRouter 上 5.6-luna / -sol 的 ②），不绑组就记 $0。
  // 设计稿：本分支 PR 的 1a–1e 五态（照稿实现）。
  const costPlatform = provider
    ? costReportingPlatform({ platform: provider.platform, baseUrl: provider.baseUrl, standard: provider.apiStandard })
    : undefined;
  const costReported = !!provider && !!costPlatform
    && reportsCostFor({ platform: provider.platform, baseUrl: provider.baseUrl, standard: provider.apiStandard }, form.modelId);
  const costPlatformName = costPlatform ? t(`aiConfig.platforms.${costPlatform}`) : "";
  const feeNote = !costPlatform
    ? undefined
    : costReported
      ? t(boundFeeGroup ? "aiConfig.models.feeReportedNoteBound" : "aiConfig.models.feeReportedNote", { platform: costPlatformName })
      : boundFeeGroup ? t("aiConfig.models.feeUnreportedNote") : undefined;
  const feeHint = boundFeeGroup
    ? t("aiConfig.models.feeGroupHint")
    : costReported ? t("aiConfig.models.feeGroupHintReported") : t("aiConfig.models.feeGroupHintUnbound");

  return (
    <>
      {/* ── 身份 — never folds ─────────────────────────────────────────────── */}
      <Section label={t("aiConfig.models.secIdentity")} open summary="" unset={false}>
        <Field label="Model ID" hint={t("aiConfig.models.briefModelId")} {...whyProps("mid", t("aiConfig.models.whyModelId"))}>
          {!existing && !isComfy && (
            <div className={s.fetchRow}>
              <button className={styles.fetchBtn} onClick={handleFetch} disabled={fetching || vertexExpress}>
                {fetching ? t("aiConfig.models.fetching") : t("aiConfig.models.fetchBtn")}
              </button>
              <Select className={s.fetchSelect}
                value=""
                placeholder={t("aiConfig.models.prefill")}
                ariaLabel={t("aiConfig.models.prefill")}
                options={getModelPresets().filter((p) => (!vertexExpress || p.vendor === "Google")
                  && (!vertexNanoUnavailable || !isNanoBanana3(p.id)))
                  .map((p) => ({ value: p.id, label: p.name ?? p.id, group: p.vendor }))}
                searchable
                searchPlaceholder={t("ai.modelPicker.search")}
                noResultsText={t("ai.modelPicker.noMatch")}
                onChange={applyModelPreset} />
            </div>
          )}
          {vertexExpress && <Note text={t("aiConfig.providers.vertex.expressNoCatalog")} />}
          {vertexNanoUnavailable && (vertexNanoBlocked
            ? <div className={styles.errorNote} role="status">{vertexModelNote}</div>
            : <Note text={vertexModelNote} />)}
          {!existing && !isComfy && fetchedList.length > 0 && (
            <div className={s.fetchRow}>
              <Select className={s.fetchSelect}
                value={form.modelId}
                placeholder={t("aiConfig.models.selectOption")}
                options={fetchedList.filter((m) => !vertexNanoUnavailable || !isNanoBanana3(m.id))
                  .map((m) => ({ value: m.id, label: m.name }))}
                ariaLabel={t("aiConfig.models.selectOption")}
                searchable
                searchPlaceholder={t("ai.modelPicker.search", { defaultValue: "搜索模型…" })}
                noResultsText={t("ai.modelPicker.noMatch", { defaultValue: "没有匹配的模型" })}
                onChange={(v) => {
                  const m = fetchedList.find((x) => x.id === v);
                  if (!m) return;
                  setForm((f) => ({ ...f, modelId: m.id, name: m.name }));
                  applyCalibration(m.id);
                }} />
            </div>
          )}
          <input className={inputCls(false, s.mono)} placeholder="deepseek-flash" value={form.modelId}
            onChange={(e) => setForm({ ...form, modelId: e.target.value })}
            onBlur={(e) => applyCalibration(e.target.value)} />
        </Field>
        <Field label={t("aiConfig.models.displayNameLabel")} hint={t("aiConfig.models.briefName")}>
          <input className={inputCls(false)} placeholder={t("aiConfig.models.phNameSame")} value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
      </Section>

      {/* ── 计费 ───────────────────────────────────────────────────────────── */}
      {/*
        价格不在这张表上，在组里（设计稿 05l 屏 1e）。这一节从「三格单价」
        变成「选一个组」：同一家十几个模型抄同一份价、改价要改十几处，那是
        这次改动要解决的问题本身。这个模型的历史用量一分不动——每一行都抄
        着当时的价（lib/ai/usageRow）。
      */}
      <Section
        label={t("aiConfig.models.secPricing")}
        open={open.price}
        onToggle={() => toggleSection("price")}
        summary={feeSummary(boundFeeGroup, feeWords)}
        unset={!boundFeeGroup}
      >
        <Field
          label={t("aiConfig.models.feeGroupLabel")}
          hint={feeHint}
          note={feeNote}
          noteTone={costReported ? "ok" : "faint"}
          warn={costPlatform && !costReported && !boundFeeGroup
            ? t("aiConfig.models.feeUnreportedWarn", { platform: costPlatformName })
            : undefined}
        >
          {/* 应用自己的下拉，不是原生 `<select>`：浏览器的弹出菜单没法主题化，
              而这个列表要按厂商分段、还要能搜。「未绑定」是一个 value 为空的
              **真选择**（不是 placeholder），所以它在列表里排第一。 */}
          <Select
            className={s.fieldSelect}
            value={form.feeGroupId}
            options={[
              { value: "", label: t("aiConfig.fees.unbound") },
              ...feeGroupOptions(
                feeGroups,
                (g) => `${g.name || t("aiConfig.fees.untitled")} — ${feeSummary(g, feeWords)}`,
                t("aiConfig.fees.vendorNone"),
              ),
            ]}
            ariaLabel={t("aiConfig.models.feeGroupLabel")}
            searchable
            searchPlaceholder={t("aiConfig.fees.pickSearch")}
            noResultsText={t("aiConfig.fees.pickNoMatch")}
            onChange={(v) => setForm({ ...form, feeGroupId: v })}
          />
        </Field>
      </Section>

      {isRetrievalModel && <Section label={t("semantic.protocol")} open summary="" unset={false}>
        <Field label={t("semantic.protocol")} hint="">
          <Select className={s.fieldSelect} value={retrieval.format}
            options={Object.keys(RETRIEVAL_PATHS).filter((f) => isRerankFormat(f as RetrievalConfig["format"]) === (form.type === "rerank"))
              .map((value) => ({ value, label: t(`semantic.format.${value}`) }))}
            ariaLabel={t("semantic.protocol")} onChange={(value) => {
              const format = value as RetrievalConfig["format"];
              setRetrieval({ ...retrieval, format, path: RETRIEVAL_PATHS[format] });
            }} />
        </Field>
        <Field label={t("semantic.path")} hint={t("semantic.pathHint")}>
          <input aria-invalid={!validRetrievalPath(retrieval.path)} aria-describedby={!validRetrievalPath(retrieval.path) ? "retrieval-path-error" : undefined} aria-label={t("semantic.path")} className={inputCls(false)} value={retrieval.path} onChange={(e) => setRetrieval({ ...retrieval, path: e.target.value })} />
          {!validRetrievalPath(retrieval.path) && <p id="retrieval-path-error" className={styles.errorNote} role="status">{t("semantic.invalidPath")}</p>}
        </Field>
        {form.type === "embedding" && <>
          <Field label={t("semantic.queryPrefix")} hint="">
            <input aria-label={t("semantic.queryPrefix")} className={inputCls(false)} value={retrieval.queryPrefix ?? ""} onChange={(e) => setRetrieval({ ...retrieval, queryPrefix: e.target.value })} />
          </Field>
          <Field label={t("semantic.documentPrefix")} hint="">
            <input aria-label={t("semantic.documentPrefix")} className={inputCls(false)} value={retrieval.documentPrefix ?? ""} onChange={(e) => setRetrieval({ ...retrieval, documentPrefix: e.target.value })} />
          </Field>
        </>}
      </Section>}

    </>
  );
}
