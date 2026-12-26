import i18n from "../../i18n";
import { digest } from "../context/embeddingCache";
import { resolveLorePins } from "../lore/resolvePins";
import { facetKey } from "../context/loreSelect";
import { prepareStateGroups, type StateGroupRequest } from "../context/stateGroups";
import { readFile } from "../fs/fileio";
import { isSamePath } from "../paths";
import { isHiddenFacetIsolated } from "../lore/hidden";
import type { LoreIndex } from "../lore/model";
import { roleplayHiddenAccess } from "./context";
import { residentPathsForAgent, resolveCharacterKnowledge } from "./knowledge";
import type { AuthorPersona, FacetStateChange, RoleplayAgent, SceneTurn } from "./model";
import { listArchives } from "./store";
import { parseTranscript } from "./transcript";

/** Transcript indices address the append-only file. At an inference boundary
 * put confirmed replies beside the question the runtime actually answered.
 * Older or hand-edited transcripts may have no association; keep their order. */
function conversationOrder(turns: readonly SceneTurn[]) {
  const replies = new Map<number, SceneTurn[]>();
  const sequence: SceneTurn[] = [];
  for (const turn of turns) {
    const parent = turn.speaker === "agent" && turn.replyTo !== undefined ? replies.get(turn.replyTo) : undefined;
    if (parent) parent.push(turn);
    else {
      sequence.push(turn);
      if (turn.speaker === "author") replies.set(turn.index, []);
    }
  }
  return sequence.flatMap((turn) => [turn, ...(replies.get(turn.index) ?? [])]);
}

export function roleplayTurnWindow(turns: readonly SceneTurn[], authorIndex: number) {
  const question = turns.find((turn) => turn.index === authorIndex && turn.speaker === "author");
  const prior = turns.filter((turn) => turn.speaker === "author" ? turn.index < authorIndex
    : turn.replyTo === undefined || turn.replyTo < authorIndex);
  return { prior: conversationOrder(prior), question };
}

/** Old transcripts encode confirmed current/target values as hidden metadata.
 * Translate those at their original turn, using only this character's own
 * real members. Rewinding the transcript also removes the associated evidence. */
function legacyEvidence(rows: readonly FacetStateChange[], agent: RoleplayAgent, index: LoreIndex): string[] {
  const entity = Object.values(index).flat().find((e) => isSamePath(e.dirPath, agent.primaryDirPath));
  if (!entity) return [];
  const member = (file: string | null) => file === null ? undefined : entity.facets.find((f) =>
    isSamePath(entity.dirPath + "/" + f.file, entity.dirPath + "/" + file));
  return rows.flatMap((row) => {
    if (!isSamePath(row.entity, entity.dirPath)) return [];
    const now = member(row.current);
    const will = member(row.target);
    const group = entity.stateGroups?.find((g) => g.id === (now?.group ?? will?.group)
      || g.id === row.group || g.name === row.group);
    return group ? [`${entity.name} / ${group.name} · current: ${now?.title ?? "unknown"} · planned: ${will?.title ?? "none"}`] : [];
  });
}

function narrative(turns: readonly SceneTurn[], initial: readonly FacetStateChange[], agent: RoleplayAgent, index: LoreIndex) {
  const lines = legacyEvidence(initial, agent, index);
  for (const turn of turns) {
    lines.push(`${turn.speakerName || turn.speaker}: ${turn.text}`);
    if (turn.facetStates?.length) lines.push(...legacyEvidence(turn.facetStates, agent, index));
  }
  return lines.join("\n");
}

/** An outsider's form mentioned in the visible scene may be a guess. Give
 * the reader its matching name, reserving unseen synonyms, summaries and the
 * actual body until a grounded before/now value confirms the observation. */
export async function visibleStateIndex(agent: RoleplayAgent, index: LoreIndex, mentioned: string) {
  const visible: LoreIndex = {};
  const hidden = new Set<string>();
  const realKeys = new Map<string, string>();
  const memberLabels = new Map<string, string>();
  const unidentifiedDirs = new Set<string>();
  const entries = Object.values(index).flat();
  const access = roleplayHiddenAccess(agent, index);
  const primaryDir = entries.find((entry) => isSamePath(entry.dirPath, agent.primaryDirPath))?.dirPath;
  const bindings = [...resolveLorePins(residentPathsForAgent(agent, index), entries).values()];
  const boundDirs = new Set(bindings.map(({ entity }) => entity.dirPath));
  const boundCores = new Set(bindings.filter(({ facetFile }) => facetFile === null).map(({ entity }) => entity.dirPath));
  const boundFacets = new Set(bindings.flatMap(({ entity, facetFile }) =>
    facetFile ? [facetKey(entity.dirPath, facetFile)] : []));
  const lower = mentioned.toLowerCase();
  const mentionedName = (word: string) => !!word.trim() && lower.includes(word.toLowerCase());
  for (const [category, entries] of Object.entries(index)) {
    visible[category] = await Promise.all(entries.map(async (entry) => {
      if (entry.dirPath === primaryDir) {
        if (!entry.facets.some((facet) => isHiddenFacetIsolated(entry.dirPath, facet, access))) return entry;
        const kept = entry.facets.filter((facet) => {
          if (!isHiddenFacetIsolated(entry.dirPath, facet, access)) return true;
          hidden.add(facetKey(entry.dirPath, facet.file));
          return false;
        });
        return { ...entry, facets: kept };
      }
      if (!entry.stateGroups?.length) {
        if (!entry.facets.some((facet) => isHiddenFacetIsolated(entry.dirPath, facet, access))) return entry;
        const kept = entry.facets.filter((facet) => {
          if (!isHiddenFacetIsolated(entry.dirPath, facet, access)) return true;
          hidden.add(facetKey(entry.dirPath, facet.file));
          return false;
        });
        return { ...entry, facets: kept };
      }
      if (!mentionedName(entry.name) && !boundCores.has(entry.dirPath)) unidentifiedDirs.add(entry.dirPath);
      const projected = await Promise.all(entry.facets.map(async (facet) => {
        if (isHiddenFacetIsolated(entry.dirPath, facet, access)) {
          hidden.add(facetKey(entry.dirPath, facet.file));
          return null;
        }
        if (!facet.group) return facet;
        const key = facetKey(entry.dirPath, facet.file);
        if (boundFacets.has(key)) {
          memberLabels.set(key, facet.title);
          return facet;
        }
        hidden.add(key);
        const mentionedNames = [...new Set([facet.title, ...facet.keys])].filter(mentionedName);
        const [title, ...keys] = mentionedNames;
        if (!title) return null;
        const id = await digest(JSON.stringify([entry.category, entry.id, facet.file]));
        const file = `candidate/${id}`;
        realKeys.set(facetKey(entry.dirPath, file), key);
        memberLabels.set(key, title);
        return { ...facet, file, title, keys, summary: undefined };
      }));
      const facets = projected.filter((facet) => facet !== null);
      const needed = new Set(facets.map((facet) => facet.group));
      // Entry, category and group IDs can all be author-written spoilers. Hash
      // the meaning too so an edited definition invalidates old observations.
      const groupIds = new Map(await Promise.all(entry.stateGroups.filter((group) => needed.has(group.id)).map(async (group) => {
        const id = await digest(JSON.stringify([entry.category, entry.id, group.id, group.description]));
        return [group.id, id] as const;
      })));
      const stateGroups = [...groupIds.values()].map((id) => ({
        id, name: i18n.t("narrativeState.perception"), description: "",
      }));
      const [name = "", ...aliases] = [entry.name, ...entry.aliases].filter((word) =>
        mentionedName(word) || (word === entry.name && boundDirs.has(entry.dirPath)));
      return { ...entry, category: "observed", id: "", name, aliases, stateGroups,
        facets: facets.map((facet) => ({ ...facet, group: groupIds.get(facet.group ?? "") ?? null })) };
    }));
  }
  return { visible, hidden, realKeys, memberLabels, unidentifiedDirs, boundDirs, primaryDir };
}

export async function roleplayStateContext(opts: {
  projectPath: string; agent: RoleplayAgent; sceneNo: number; prior: readonly SceneTurn[];
  initial?: readonly FacetStateChange[]; turnText: string; matchText: string; refDirs: readonly string[];
  loreIndex: LoreIndex; scope: StateGroupRequest["scope"]; persona?: AuthorPersona | null; conn: StateGroupRequest["conn"];
  signal: AbortSignal; maxChars: number; isCurrent: () => boolean;
  timelineKey?: string;
  priorSceneNarratives?: readonly string[];
}) {
  const { agent, loreIndex, projectPath, sceneNo } = opts;
  const resolved = resolveCharacterKnowledge(agent, loreIndex, opts.persona ?? null, opts.scope);
  if (agent.kind !== "character" || !Object.values(resolved.effectiveIndex).flat().some((e) => e.stateGroups?.length)) return {};
  const scenes = [narrative(opts.prior, opts.initial ?? [], agent, loreIndex)];
  let incomplete = false;
  if (opts.priorSceneNarratives) {
    scenes.push(...opts.priorSceneNarratives);
  } else if (sceneNo > 1) {
    try {
      for (const archive of await listArchives(projectPath, agent.id)) {
        if (archive.no >= sceneNo) continue;
        if (archive.discarded) break;
        opts.signal.throwIfAborted();
        const previous = parseTranscript(await readFile(archive.path));
        scenes.push(narrative(conversationOrder(previous.turns), previous.initialFacetStates ?? [], agent, loreIndex));
      }
    } catch {
      opts.signal.throwIfAborted();
      incomplete = true;
    }
  }
  const acceptedText = scenes.reverse().filter(Boolean).join("\n\n");
  const { visible, hidden, realKeys, memberLabels, unidentifiedDirs, boundDirs, primaryDir } = await visibleStateIndex(agent, resolved.effectiveIndex, [acceptedText, opts.turnText, opts.matchText].join("\n"));
  for (const dir of opts.refDirs) unidentifiedDirs.delete(dir);
  const state = await prepareStateGroups({
    projectPath, timeline: opts.timelineKey ?? `roleplay:${agent.id}:${sceneNo}`, acceptedText, turnText: opts.turnText,
    // Quoted/referenced material can select details but cannot enact a change.
    rewriteText: opts.matchText !== opts.turnText ? opts.matchText : undefined,
    loreIndex: visible, scope: resolved.effectiveScope, explicitDirs: [
      ...opts.refDirs, ...boundDirs,
      ...(primaryDir ? [primaryDir] : []),
    ],
    conn: opts.conn, signal: opts.signal, maxChars: opts.maxChars, isCurrent: opts.isCurrent,
  });
  const realKey = (key: string) => realKeys.get(key) ?? key;
  for (const key of state.facetKeys) {
    if (state.enactedFacetKeys.has(key)) hidden.delete(realKey(key));
  }
  const facetKeys = new Set([...state.facetKeys].map(realKey).filter((key) => !hidden.has(key)));
  return { stateGroups: { ...state, facetKeys, memberLabels, unidentifiedDirs, degraded: state.degraded || incomplete }, hiddenFacets: hidden };
}
