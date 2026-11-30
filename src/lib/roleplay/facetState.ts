import { digest } from "../context/embeddingCache";
import { facetKey, parsePins } from "../context/loreSelect";
import { prepareStateGroups, type StateGroupRequest } from "../context/stateGroups";
import { readFile } from "../fs/fileio";
import type { LoreIndex } from "../lore/model";
import type { FacetStateChange, RoleplayAgent, SceneTurn } from "./model";
import { listArchives } from "./store";
import { parseTranscript } from "./transcript";

/** A queued author has already written to the transcript, but their words only
 * become visible when this job reaches them. Replies to earlier jobs can have
 * been appended after this question; keep those before the current question. */
export function roleplayTurnWindow(turns: readonly SceneTurn[], authorIndex: number) {
  const question = turns.find((turn) => turn.index === authorIndex && turn.speaker === "author");
  const prior = turns.filter((turn) => turn.speaker === "agent" || turn.index < authorIndex);
  return { prior, question };
}

/** Old transcripts encode confirmed current/target values as hidden metadata.
 * Translate those at their original turn, using only this character's own
 * real members. Rewinding the transcript also removes the associated evidence. */
function legacyEvidence(rows: readonly FacetStateChange[], agent: RoleplayAgent, index: LoreIndex): string[] {
  const entity = Object.values(index).flat().find((e) => e.dirPath === agent.primaryDirPath);
  if (!entity) return [];
  return rows.flatMap((row) => {
    if (row.entity !== entity.dirPath) return [];
    const now = entity.facets.find((f) => f.file === row.current);
    const will = entity.facets.find((f) => f.file === row.target);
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
  const lower = mentioned.toLowerCase();
  for (const [category, entries] of Object.entries(index)) {
    visible[category] = await Promise.all(entries.map(async (entry) => {
      if (entry.dirPath === agent.primaryDirPath || !entry.stateGroups?.length) return entry;
      const projected = await Promise.all(entry.facets.map(async (facet) => {
        if (!facet.group) return facet;
        const key = facetKey(entry.dirPath, facet.file);
        if (agent.boundPaths.includes(key)) return facet;
        hidden.add(key);
        const mentionedNames = [...new Set([facet.title, ...facet.keys])]
          .filter((word) => word.trim() && lower.includes(word.toLowerCase()));
        const [title, ...keys] = mentionedNames;
        if (!title) return null;
        // The filename itself can be a spoiler. Its entry-scoped SHA-256
        // identity survives insertions and reordering; no roster offset or
        // other member's metadata participates in the digest.
        const id = await digest(JSON.stringify([entry.category, entry.id, facet.file]));
        const file = `candidate/${id}`;
        realKeys.set(facetKey(entry.dirPath, file), key);
        return { ...facet, file, title, keys, summary: undefined };
      }));
      return { ...entry, facets: projected.filter((facet) => facet !== null) };
    }));
  }
  return { visible, hidden, realKeys };
}

export async function roleplayStateContext(opts: {
  projectPath: string; agent: RoleplayAgent; sceneNo: number; prior: readonly SceneTurn[];
  initial?: readonly FacetStateChange[]; turnText: string; matchText: string; refDirs: readonly string[];
  loreIndex: LoreIndex; scope: StateGroupRequest["scope"]; conn: StateGroupRequest["conn"];
  signal: AbortSignal; maxChars: number; isCurrent: () => boolean;
}) {
  const { agent, loreIndex, projectPath, sceneNo } = opts;
  if (agent.kind !== "character" || !Object.values(loreIndex).flat().some((e) => e.stateGroups?.length)) return {};
  const scenes = [narrative(opts.prior, opts.initial ?? [], agent, loreIndex)];
  let incomplete = false;
  if (sceneNo > 1) {
    try {
      for (const archive of await listArchives(projectPath, agent.id)) {
        if (archive.no >= sceneNo) continue;
        if (archive.discarded) break;
        opts.signal.throwIfAborted();
        const previous = parseTranscript(await readFile(archive.path));
        scenes.push(narrative(previous.turns, previous.initialFacetStates ?? [], agent, loreIndex));
      }
    } catch {
      opts.signal.throwIfAborted();
      incomplete = true;
    }
  }
  const acceptedText = scenes.reverse().filter(Boolean).join("\n\n");
  const { visible, hidden, realKeys } = await visibleStateIndex(agent, loreIndex, [acceptedText, opts.turnText, opts.matchText].join("\n"));
  const state = await prepareStateGroups({
    projectPath, timeline: `roleplay:${agent.id}:${sceneNo}`, acceptedText, turnText: opts.turnText,
    // Quoted/referenced material can select details but cannot enact a change.
    rewriteText: opts.matchText !== opts.turnText ? opts.matchText : undefined,
    loreIndex: visible, scope: opts.scope, explicitDirs: [
      ...opts.refDirs, ...parsePins(agent.boundPaths).map((pin) => pin.dirPath),
      ...(agent.primaryDirPath ? [agent.primaryDirPath] : []),
    ],
    conn: opts.conn, signal: opts.signal, maxChars: opts.maxChars, isCurrent: opts.isCurrent,
  });
  const realKey = (key: string) => realKeys.get(key) ?? key;
  for (const key of state.facetKeys) {
    if (state.enactedFacetKeys.has(key)) hidden.delete(realKey(key));
  }
  const facetKeys = new Set([...state.facetKeys].map(realKey).filter((key) => !hidden.has(key)));
  return { stateGroups: { ...state, facetKeys, degraded: state.degraded || incomplete }, hiddenFacets: hidden };
}
