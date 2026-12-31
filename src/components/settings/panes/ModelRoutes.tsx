import type { Provider } from "../../../lib/ai/configDb";
import type { Wire } from "../../../lib/ai/platforms";
import { resolvedImageCaps } from "../../../lib/ai/imageFamily";
import { RETRIEVAL_PATHS, isRerankFormat, type RetrievalConfig } from "../../../lib/ai/retrievalConfig";
import { useTranslation } from "react-i18next";
import { type ProtocolFamily } from "../../../lib/ai/types";
import { THINKING_CATEGORIES, type ReasoningEffort } from "../../../lib/ai/reasoning";
import { effectiveServerTools, type ServerToolId } from "../../../lib/ai/serverTools";
import { type RelayUpstreamChoice } from "../../../lib/ai/relayUpstream";
import { ROUTE_LONG, ROUTE_SHORT, type RouteProfile } from "../../../lib/ai/routes";
import { defaultImageCaps, MODEL_TYPES, ASR_FORMATS, type Model } from "../../../lib/ai/configDb";
import { ASR_DEFAULT_MODEL_ID } from "../../../lib/asr/formats";
import { DashChip, Hint } from "./ModelDrawerBits";
import s from "./ModelDrawer.module.css";
import r from "./Routes.module.css";
import { routeSeed, type ImageCapsDraft } from "./imageCapsDraft";
import { type ModelSectionControls, type SectionKey } from "./modelSectionKeys";
import { SO_LABEL_KEY } from "./ModelCapabilities";

interface ModelRoutesProps {
  controls: ModelSectionControls;
  navigation: {
    setOpen: React.Dispatch<React.SetStateAction<Record<SectionKey, boolean>>>;
    typeLine: string;
    sectionIndex: { key: SectionKey; has: boolean; }[];
    expandAll: () => void;
    toggleWhyAll: () => void;
    whyAll: boolean;
  };
  model: {
    existing: Model | undefined;
    provider: Provider | undefined;
    imageDraft: ImageCapsDraft;
    setCapsEdit: React.Dispatch<React.SetStateAction<boolean | undefined>>;
    mediaEdited: React.RefObject<{ type: boolean; pdf: boolean; }>;
    retrieval: RetrievalConfig;
    setRetrieval: React.Dispatch<React.SetStateAction<RetrievalConfig>>;
  };
  modes: {
    isImageModel: boolean;
    isAsrModel: boolean;
    isRetrievalModel: boolean;
  };
  routes: {
    channel: Provider | undefined;
    route: ProtocolFamily | undefined;
    multiRoute: boolean;
    channelRoutes: ProtocolFamily[];
    parked: Partial<Record<ProtocolFamily, RouteProfile>>;
    setPendingRoute: React.Dispatch<React.SetStateAction<ProtocolFamily | null>>;
    pendingRoute: ProtocolFamily | null;
    routeFieldsNow: () => RouteProfile;
    setParked: React.Dispatch<React.SetStateAction<Partial<Record<ProtocolFamily, RouteProfile>>>>;
    switchRoute: (next: ProtocolFamily) => void;
  };
  summary: {
    effortLabel: (e: ReasoningEffort) => string;
    routeWire: (f: ProtocolFamily) => Wire | undefined;
    declaredServerTools: ServerToolId[] | undefined;
    upstreamChoice: RelayUpstreamChoice;
  };
}

export function ModelRoutes({
  controls: { form, setForm, open, toggleSection, whyProps },
  navigation: { setOpen, typeLine, sectionIndex, expandAll, toggleWhyAll, whyAll },
  model: { existing, provider, imageDraft, setCapsEdit, mediaEdited, retrieval, setRetrieval },
  modes: { isImageModel, isAsrModel, isRetrievalModel },
  routes: { channel, route, multiRoute, channelRoutes, parked, setPendingRoute, pendingRoute,
    routeFieldsNow, setParked, switchRoute },
  summary: { effortLabel, routeWire, declaredServerTools, upstreamChoice },
}: ModelRoutesProps) {
  const { t } = useTranslation();
  /** One route's fields as the diff card lines them up (屏 06); null = unset, sends nothing. */
  const describeRoute = (p: RouteProfile | undefined, f: ProtocolFamily): { key: string; value: string | null }[] => {
    const cat = p?.thinkingCategory;
    const effort = p?.reasoningEffort && p.reasoningEffort !== "default" ? effortLabel(p.reasoningEffort) : null;
    const w = routeWire(f);
    const tools = w ? effectiveServerTools(w, declaredServerTools, form.modelId.trim(), upstreamChoice) : undefined;
    return [
      {
        key: t("aiConfig.models.secThinking"),
        value: cat ? [t(THINKING_CATEGORIES[cat].labelKey), effort].filter(Boolean).join(" · ") : effort,
      },
      { key: t("aiConfig.models.maxOutLabel"), value: p?.maxOutput ? p.maxOutput.toLocaleString() : null },
      { key: t("aiConfig.models.soLabel"), value: p?.structuredOutput ? t(SO_LABEL_KEY[p.structuredOutput]) : null },
      { key: t("aiConfig.models.tempLabel"), value: p?.temperature !== undefined ? `T ${p.temperature}` : null },
      {
        key: t("aiConfig.models.capsGroupTools"),
        value: tools?.length ? tools.map((id) => t(`aiConfig.models.serverTool_${id}`)).join(" · ") : null,
      },
    ];
  };

  return (
    <>
      {/* ── 线路条 (屏 04): the channel's routes; ink = this model's current
          one, a hairline = configured before, dashed + = offered and never
          configured. A click shows what changes (屏 06) before switching. Image
          and transcription rows pick a dedicated endpoint instead (plan §5.1.2),
          so the strip is for the conversational types only. ────────────── */}
      {channel && route && multiRoute && !isImageModel && !isAsrModel && !isRetrievalModel && (
        <div className={r.strip}>
          <div className={r.stripHead}>
            <span className={r.stripLabel}>{t("aiConfig.models.routeLabel")}</span>
            <span className={r.badges}>
              {channelRoutes.map((f) => {
                const on = f === route;
                const configured = !!parked[f];
                return (
                  <button
                    key={f}
                    type="button"
                    className={`${r.badge} ${on ? r.badgeOn : configured ? "" : r.badgeOffered}`}
                    aria-pressed={on}
                    title={on
                      ? t("aiConfig.models.routeCurrent")
                      : configured ? t("aiConfig.models.routeConfigured") : t("aiConfig.models.routeNew")}
                    onClick={() => setPendingRoute(on ? null : f)}
                  >
                    {on || configured ? ROUTE_LONG[f] : `+ ${ROUTE_LONG[f]}`}
                  </button>
                );
              })}
            </span>
          </div>
          {pendingRoute && (() => {
            const before = describeRoute(routeFieldsNow(), route);
            const after = describeRoute(parked[pendingRoute], pendingRoute);
            return (
              <div className={r.diff} role="group" aria-label={t("aiConfig.models.routeDiffTitle", { from: ROUTE_SHORT[route], to: ROUTE_SHORT[pendingRoute] })}>
                <div className={r.diffTitle}>
                  {t("aiConfig.models.routeDiffTitle", { from: ROUTE_SHORT[route], to: ROUTE_SHORT[pendingRoute] })}
                </div>
                {before.map((row, i) => (
                  <div key={row.key} className={r.diffRow}>
                    <span className={r.diffKey}>{row.key}</span>
                    <span className={row.value === null ? r.diffUnset : ""}>{row.value ?? t("aiConfig.models.routeUnset")}</span>
                    <span>→</span>
                    <span className={after[i].value === null ? r.diffUnset : ""}>{after[i].value ?? t("aiConfig.models.routeUnset")}</span>
                  </div>
                ))}
                {!parked[pendingRoute] && <div className={r.url}>{t("aiConfig.models.routeNoCopy")}</div>}
                <div className={r.diffActions}>
                  {parked[pendingRoute] && (
                    <button className={r.tinyBtn} onClick={() => {
                      setParked((p) => { const n = { ...p }; delete n[pendingRoute]; return n; });
                      setPendingRoute(null);
                    }}>
                      {t("aiConfig.models.routeForget")}
                    </button>
                  )}
                  <button className={r.tinyBtn} onClick={() => setPendingRoute(null)}>{t("aiConfig.models.cancel")}</button>
                  <button className={r.tinyBtn} onClick={() => switchRoute(pendingRoute)}>
                    {t("aiConfig.models.routeSwitch", { route: ROUTE_LONG[pendingRoute] })}
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* ── 模型类型 — the band that decides which sections exist ─────────── */}
      <div className={s.typeBand}>
        <div className={s.typeBandHead}>
          <span className={s.typeBandLabel}>{t("aiConfig.models.typeLabel")}</span>
          <div className={s.typeBandHint}>
            <Hint hint={t("aiConfig.models.briefType")} {...whyProps("type", t("aiConfig.models.whyType"))} />
          </div>
        </div>
        <div className={s.chips}>
          {MODEL_TYPES.map((type) => (
            <DashChip
              key={type}
              label={t(`aiConfig.modelTypes.${type}`)}
              active={form.type === type}
              swatch={`var(--color-type-${type === "embedding" ? "vision" : type === "rerank" ? "multimodal" : type}-fg)`}
              onClick={() => {
                mediaEdited.current.type = true;
                // Seed from the provider's protocol the first time this
                // becomes an image model, so the common case needs no
                // thought and the odd one is still overridable. The Gemini
                // wire only serves Gemini image models, so the dialect is
                // known there; elsewhere (dall-e vs gpt-image vs a relay)
                // it stays the author's call.
                if (type === "embedding" || type === "rerank") {
                  const format = type === "rerank"
                    ? isRerankFormat(retrieval.format) ? retrieval.format : "cohere-rerank"
                    : isRerankFormat(retrieval.format) ? "openai-embedding" : retrieval.format;
                  setRetrieval((config) => config.format === format ? config : { format, path: RETRIEVAL_PATHS[format] });
                }

                // Becoming a transcription model picks its (only) endpoint
                // and, when the identity fields are still empty, the
                // recommended DashScope id and a name; leaving it drops the
                // endpoint, since the type is what the format hangs off.
                const asrSeed = type === "asr"
                  ? {
                      asrFormat: form.asrFormat || ASR_FORMATS[0],
                      modelId: form.modelId || ASR_DEFAULT_MODEL_ID[form.asrFormat || ASR_FORMATS[0]],
                      name: form.name || t("aiConfig.models.asrDefaultName"),
                      translateFormat: "" as const,
                    }
                  : { asrFormat: "" as const };
                setForm({ ...form, type, ...asrSeed });
                if (type === "image" && !existing && provider) {
                  // Both by the route the pictures would actually go to — 自动
                  // on DashScope's native route is DashScope, and edits.
                  const decl = imageDraft.route ? { route: imageDraft.route } : undefined;
                  setCapsEdit(resolvedImageCaps(form.modelId, { dialect: form.capsDialect || undefined })?.edit ?? defaultImageCaps(provider.apiStandard, decl).edit ?? false);
                  const seedSizes = routeSeed(
                    null, { standard: provider.apiStandard, ...imageDraft }, form.capsSizes,
                  ).sizes;
                  if (seedSizes !== undefined) setForm((f) => ({ ...f, capsSizes: seedSizes }));
                }
                // A section swap the author asked for: show the new one.
                setOpen((o) => ({
                  ...o,
                  image: type === "image" ? true : o.image,
                  asr: type === "asr" ? true : o.asr,
                }));
              }}
            />
          ))}
        </div>
        <div className={s.typeLine}>{typeLine}</div>
      </div>

      <div className={s.meta}>
        {/* 节目录 — replaces 「N 节有值」: which sections this type has, which
            hold a value, and a click folds or unfolds that one. */}
        <span className={s.index}>
          {sectionIndex.map(({ key, has }) => (
            <span
              key={key}
              role="button"
              tabIndex={0}
              className={`${s.indexItem} ${open[key] ? s.indexItemOpen : ""}`}
              onClick={() => toggleSection(key)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSection(key); } }}
              aria-expanded={open[key]}
            >
              <span className={`${s.indexMark} ${has ? s.indexMarkSet : ""}`} />
              {t(`aiConfig.models.idx_${key}`)}
            </span>
          ))}
        </span>
        <span className={s.metaSpacer} />
        <button type="button" className={s.metaLink} onClick={expandAll}>{t("aiConfig.models.expandAll")}</button>
        <button type="button" className={s.metaLink} onClick={toggleWhyAll}>
          {whyAll ? t("aiConfig.models.hideNotes") : t("aiConfig.models.allNotes")}
        </button>
      </div>
    </>
  );
}
