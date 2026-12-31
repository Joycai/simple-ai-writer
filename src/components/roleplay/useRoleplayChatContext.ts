import { resolveLorePins } from "../../lib/lore/resolvePins";
import { facetKey } from "../../lib/context/loreSelect";
import { isSamePath, baseName, pathKey } from "../../lib/paths";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useRoleplayStore, type LiveSession } from "../../stores/roleplayStore";
import { useLoreStore } from "../../stores/loreStore";
import { loadPersonaCard } from "../../lib/roleplay/store";
import { useProjectStore } from "../../stores/projectStore";
import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { providerFor } from "../../lib/ai/routes";
import { usePlannedLimits } from "../ai/usePlannedLimits";
import { useAiStore } from "../../stores/aiStore";
import { useAppStore, LORE_BUDGET_MAX, LORE_BUDGET_OPTIONS } from "../../stores/appStore";
import { computeContextBreakdown, computePreflightBreakdown } from "../../lib/agent/contextBreakdown";
import { plannedToolTokens } from "../../lib/agent/toolCost";
import { effectiveInputCeiling, inputCeilingFor } from "../../lib/context/budget";
import { presetFor, subAgentsFor } from "../../lib/roleplay/presets";
import {
  countLiveFacetOverrides, effectiveKnowledge, grantConfidantInKnowledge, removeStalePathFromKnowledge,
  residentPathsForAgent, resolveCharacterKnowledge,
} from "../../lib/roleplay/knowledge";
import { chainCanSeeImages, withSessionOverrides, type SubAgentKind } from "../../lib/agent/subagentModel";
import { useImageDataUrl } from "../lore/useImageDataUrl";
import type { RoleplayAgent } from "../../lib/roleplay/model";

/** 一个稳定的空数组：会话还没建起来时给它，省得每帧换一个新引用。 */
const EMPTY_SUBS: SubAgentKind[] = [];

export function useRoleplayChatContext(
  agent: RoleplayAgent,
  session: LiveSession | undefined,
  setRefError: (error: string) => void,
) {
  const { t } = useTranslation();
  const globalAuthorPersona = useRoleplayStore((s) => s.authorPersona);
  const updateAgent = useRoleplayStore((s) => s.updateAgent);
  const loreIndex = useLoreStore((s) => s.index);
  const projectPath = useProjectStore((s) => s.projectPath);
  const avatarPath = useMemo(() => {
    if (agent.kind === "narrator" || !agent.primaryDirPath) return null;
    for (const entities of Object.values(loreIndex)) {
      const hit = entities.find((e) => isSamePath(e.dirPath, agent.primaryDirPath));
      if (hit) return hit.avatarPath;
    }
    return null;
  }, [loreIndex, agent.kind, agent.primaryDirPath]);
  const avatarUrl = useImageDataUrl(avatarPath);

  /* 取材条上失效绑定那一行的「解除绑定」：摘掉这一条路径。扮演指令住在人设卡里而
     不在 agent 上，而 updateAgent 的 draft 要它——读回来原样写回，别的字段照抄。 */
  const unbindPath = useCallback(async (path: string) => {
    if (!projectPath) return;
    try {
      const instruction = await loadPersonaCard(projectPath, agent.id, { strict: true });
      if (useRoleplayStore.getState().projectPath !== projectPath) return;
      if (agent.kind === "character") {
        const nextKnowledge = removeStalePathFromKnowledge(agent, loreIndex, path);
        const nextBound = residentPathsForAgent({ ...agent, knowledge: nextKnowledge }, loreIndex);
        await updateAgent(agent.id, {
          kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
          boundPaths: nextBound, knowledge: nextKnowledge, modelId: agent.modelId, instruction,
        });
      } else {
        await updateAgent(agent.id, {
          kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
          boundPaths: agent.boundPaths.filter(p => p !== path), modelId: agent.modelId, instruction,
        });
      }
    } catch (cause) {
      setRefError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    }
  }, [projectPath, agent, loreIndex, updateAgent, setRefError, t]);

  const grantConfidant = useCallback(async (dirPath: string, facetFile: string) => {
    if (!projectPath) return;
    const pin = facetKey(dirPath, facetFile);
    const activeBound = residentPathsForAgent(agent, loreIndex);
    if (activeBound.some((p) => pathKey(p) === pathKey(pin))) return;
    try {
      const instruction = await loadPersonaCard(projectPath, agent.id, { strict: true });
      if (useRoleplayStore.getState().projectPath !== projectPath) return;
      const nextKnowledge = grantConfidantInKnowledge(agent, loreIndex, dirPath, facetFile);
      const nextBound = residentPathsForAgent({ ...agent, knowledge: nextKnowledge }, loreIndex);
      await updateAgent(agent.id, {
        kind: agent.kind, name: agent.name, primaryDirPath: agent.primaryDirPath,
        boundPaths: nextBound, knowledge: nextKnowledge, modelId: agent.modelId, instruction,
      });
    } catch (cause) {
      setRefError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    }
  }, [projectPath, agent, loreIndex, updateAgent, setRefError, t]);
  const models = useAiStore((s) => s.models);
  const modelGroups = useAiStore((s) => s.modelGroups);
  const providers = useAiStore((s) => s.providers);
  const subAgents = useAiStore((s) => s.subAgents);
  const activeModelId = useAiStore((s) => s.activeModelId);
  const boundModels = useMemo(
    () => resolveModelSelection(agent.modelId ?? activeModelId, chatModels(models), modelGroups, (model) => !!providerFor(model, providers)),
    [models, modelGroups, providers, agent.modelId, activeModelId],
  );
  const boundModel = boundModels[0];
  // The window the run plans with — the author's, else the platform's.
  const contextWindow = usePlannedLimits(boundModel).contextSize;
  const disabledSubs = session?.disabledSubAgents ?? EMPTY_SUBS;
  // 过 `subAgentsFor`：下面两个消费者都必须和 `roleplayStore` 跑时看到的是
  // 同一份 subs——`canSeeImages` 决定附件候选，`toolTokens` 画的是折叠线。
  const effectiveSubs = useMemo(
    () => subAgentsFor(agent.kind, withSessionOverrides(subAgents, disabledSubs)),
    [agent.kind, subAgents, disabledSubs],
  );
  /**
   * 这条链看不看得见图片：本模型是多模态，或者识图子代理还开着。看不见就不把
   * 图片放进候选——挂一个模型物理上读不到的附件，作者只会看见一个芯片，然后
   * 角色像什么都没有一样回答。
   */
  const canSeeImages = boundModels.some((model) => chainCanSeeImages(model, effectiveSubs, models, modelGroups))
    || chainCanSeeImages(undefined, effectiveSubs, models, modelGroups);

  const loreBudgetTokens = useAppStore((s) => s.loreBudgetTokens);
  const setLoreBudgetTokens = useAppStore((s) => s.setLoreBudgetTokens);
  /**
   * 「提高预算」跨一档，和写作面板那个同名入口走同一条梯子——两处都叫「提高
   * 预算」，点下去却跨不同的步长，是最容易让作者对不上账的一种不一致。
   */
  const raiseLoreBudget = () => {
    const next = LORE_BUDGET_OPTIONS.find((n) => n > loreBudgetTokens);
    setLoreBudgetTokens(next ?? Math.min(LORE_BUDGET_MAX, loreBudgetTokens * 2));
  };

  const contextUtilization = useAppStore((s) => s.contextUtilization);
  const autoCompact = useAppStore((s) => s.autoCompact);
  const compactTriggerTokens = useAppStore((s) => s.compactTriggerTokens);
  const compactTriggerRatio = useAppStore((s) => s.compactTriggerRatio);
  /**
   * 工具 schema 的开销。按**路由之后**的工具算（子代理会摘掉 read_image、补上
   * delegate），否则这一段会和它旁边那排芯片说的不是同一回事。
   *
   * 走 `plannedToolTokens` 而不是自己拼 `estimateToolsTokens(getToolDefinitions(
   * routePlannedTools(...)))`：`roleplayStore` 算 `messageCeiling` 用的就是它，
   * 而构成条画的那条折叠线必须和运行时真正的触发点是同一个数。手抄一份等价实现
   * 是这类漂移的标准起点——它今天恰好相等（扮演的 finishPolicy 是 force-text，
   * 没有 handoff 那一项），明天就未必。`toolCost` 的注释写着「一个函数，一个定义」。
   */
  const toolTokens = useMemo(
    () => plannedToolTokens(presetFor(agent.kind), effectiveSubs, models, { providers, modelGroups }),
    [agent.kind, effectiveSubs, models, providers, modelGroups],
  );
  const contextVersion = session?.contextVersion ?? 0;
  const context = useMemo(
    () => computeContextBreakdown(
      session?.history ?? null,
      session?.meta ?? null,
      toolTokens,
      effectiveInputCeiling(contextWindow, contextUtilization, toolTokens),
      contextWindow ?? 0,
      { autoCompact, triggerTokens: compactTriggerTokens, triggerRatio: compactTriggerRatio },
      inputCeilingFor(contextWindow, contextUtilization),
    ),
    // `contextVersion` 才是真正的触发器：history 是就地改的，引用永远不变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session?.history, session?.meta, contextVersion, toolTokens, contextWindow, contextUtilization,
      autoCompact, compactTriggerTokens, compactTriggerRatio],
  );

  /**
   * 预估态要的四样：三段 token、常驻里的主角名、只进了标题的条数、失效条数。
   *
   * `preflight` 由 `checkBindings` / `refreshPreflight` 维护（store 级，因为它对
   * 没打开过的 agent 也要存在）。没有它就不画预估——宁可维持现状，也别画一条
   * 编出来的条。
   */
  const preflight = useRoleplayStore((s) => s.preflight[agent.id]);
  const preflightBar = useMemo(() => {
    if (!preflight) return null;
    return {
      pre: computePreflightBreakdown(
        preflight,
        toolTokens,
        effectiveInputCeiling(contextWindow, contextUtilization, toolTokens),
        contextWindow ?? 0,
      ),
      resident: preflight.resident.filter((p) => p.kind === "primary").map((p) => p.name),
      unexpanded: preflight.resident.filter((p) => p.unexpanded).length,
      stale: preflight.stalePaths.length,
    };
  }, [preflight, toolTokens, contextWindow, contextUtilization]);

  const charKnowledge = useMemo(
    () => effectiveKnowledge(agent, loreIndex),
    [agent, loreIndex],
  );
  const isRestrictedPool = charKnowledge?.mode === "restricted";
  const effectiveBoundPaths = useMemo(
    () => residentPathsForAgent(agent, loreIndex),
    [agent, loreIndex],
  );
  const boundCount = effectiveBoundPaths.length;
  const poolCount = charKnowledge?.pool.length ?? 0;
  const tempPersonaEntity = useMemo(() => {
    if (!isRestrictedPool) return null;
    const persona = agent.authorPersona ?? globalAuthorPersona;
    const resolved = resolveCharacterKnowledge(agent, loreIndex, persona);
    if (!resolved.temporaryPersonaDir) return null;
    return Object.values(loreIndex).flat().find((e) => e.dirPath === resolved.temporaryPersonaDir) ?? null;
  }, [isRestrictedPool, agent, globalAuthorPersona, loreIndex]);
  const boundEntries = useMemo(() => {
    const pins = resolveLorePins(effectiveBoundPaths, Object.values(loreIndex).flat());
    return effectiveBoundPaths.map((raw) => {
      const pin = pins.get(raw);
      const entity = pin?.entity;
      const facet = entity?.facets?.find((f) => f.file === pin?.facetFile);
      const gone = !pin;
      return {
        raw,
        label: entity
          ? `${entity.name}${facet ? ` · ${facet.title}` : ""}`
          : baseName(raw),
        gone,
      };
    });
  }, [effectiveBoundPaths, loreIndex]);

  const poolEntries = useMemo(() => {
    if (!charKnowledge) return [];
    const byKey = new Map(Object.values(loreIndex).flat().map((e) => [pathKey(e.dirPath), e] as const));
    return charKnowledge.pool.map((item) => {
      const entity = byKey.get(pathKey(item.dirPath));
      const { resident: resCount, hidden: hidCount } = entity
        ? countLiveFacetOverrides(entity.facets, item.facets)
        : {
            resident: Object.values(item.facets ?? {}).filter((v) => v === "resident").length,
            hidden: Object.values(item.facets ?? {}).filter((v) => v === "hidden").length,
          };
      const tags: string[] = [];
      if (item.core === "resident") tags.push(t("roleplay.knowledge.coreResidentShort", { defaultValue: "主条目常驻" }));
      if (resCount > 0) tags.push(t("roleplay.knowledge.facetResidentCount", { n: resCount, defaultValue: `${resCount} 常驻` }));
      if (hidCount > 0) tags.push(t("roleplay.knowledge.facetHiddenCount", { n: hidCount, defaultValue: `${hidCount} 隐藏` }));
      return {
        dirPath: item.dirPath,
        label: entity
          ? `${entity.name}${tags.length ? `（${tags.join(" · ")}）` : ""}`
          : baseName(item.dirPath),
        gone: !entity,
      };
    });
  }, [charKnowledge, loreIndex, t]);

  const primaryResidentEntries = useMemo(() => {
    if (!charKnowledge?.primaryFacets || !agent.primaryDirPath) return [];
    const primaryEntity = Object.values(loreIndex).flat().find((e) => isSamePath(e.dirPath, agent.primaryDirPath));
    return Object.entries(charKnowledge.primaryFacets)
      .filter(([, vis]) => vis === "resident")
      .map(([file]) => {
        const facet = primaryEntity?.facets.find((f) => f.file === file);
        return {
          key: `${agent.primaryDirPath}#${file}`,
          label: `${primaryEntity?.name ?? agent.name} · ${facet?.title ?? file}`,
          gone: !facet,
        };
      });
  }, [charKnowledge, agent.primaryDirPath, agent.name, loreIndex]);

  return {
    avatarUrl, boundCount, boundEntries, poolCount, poolEntries, primaryResidentEntries,
    tempPersonaEntity, isRestrictedPool, effectiveBoundPaths, unbindPath, grantConfidant,
    canSeeImages, disabledSubs, raiseLoreBudget, context, contextVersion, preflightBar,
  };
}

export type RoleplayChatContext = ReturnType<typeof useRoleplayChatContext>;
