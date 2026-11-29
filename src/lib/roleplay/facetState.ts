import { facetKey } from "../context/loreSelect";
import { planRequest } from "../ai/capability/plan";
import { connOptions, type ConnPair } from "../ai/conn";
import type { StreamMessage } from "../ai/types";
import { parseFrontmatter } from "../fs/markdown";
import { readEntityFile } from "../lore/entity";
import type { LoreFacet, LoreIndex } from "../lore/model";
import type { FacetStateChange, RoleplayAgent, SceneTurn } from "./model";

export function supportsFacetState(conn: ConnPair): boolean {
  return planRequest(connOptions({ ...conn, apiKey: "" })).functionCalling;
}

/** Only the character this conversation is playing gets mutable facet state. */
export function facetGroups(agent: RoleplayAgent, index: LoreIndex, enabled = true) {
  const entity = enabled && agent.kind === "character" && agent.primaryDirPath
    ? Object.values(index).flat().find((entry) => entry.dirPath === agent.primaryDirPath)
    : undefined;
  const groups = new Map<string, LoreFacet[]>();
  const keys = new Set<string>();
  if (entity) {
    for (const facet of entity.facets ?? []) {
      if (!facet.group) continue;
      const members = groups.get(facet.group) ?? [];
      members.push(facet);
      groups.set(facet.group, members);
      keys.add(facetKey(entity.dirPath, facet.file));
    }
  }
  return { entity, groups, keys };
}

type FacetGroups = ReturnType<typeof facetGroups>;

export function facetStateKey(config: FacetGroups): string | null {
  if (!config.entity || !config.groups.size) return null;
  const groups = [...config.groups].sort(([a], [b]) => a.localeCompare(b))
    .map(([group, members]) => [group, members.map((facet) => facet.file).sort()]);
  return JSON.stringify([config.entity.dirPath, groups]);
}

export function restoreFacetStates(
  agent: RoleplayAgent, config: FacetGroups, turns: readonly SceneTurn[],
  initialFacetStates: readonly FacetStateChange[] = [],
): Map<string, FacetStateChange> {
  const states = new Map<string, FacetStateChange>();
  const entity = config.entity?.dirPath;
  if (!entity) return states;
  for (const [group, members] of config.groups) {
    const bound = members.filter((facet) => agent.boundPaths.includes(facetKey(entity, facet.file)));
    if (bound.length === 1) states.set(group, { entity, group, current: bound[0].file, target: null });
  }
  const apply = (row: FacetStateChange) => {
    const members = config.groups.get(row.group);
    if (row.entity !== entity || !members) return;
    const valid = (file: string | null) => members.some((facet) => facet.file === file) ? file : null;
    const current = valid(row.current);
    const target = valid(row.target);
    states.set(row.group, { entity, group: row.group, current, target });
  };
  initialFacetStates.forEach(apply);
  for (const turn of turns) {
    if (turn.speaker === "agent") turn.facetStates?.forEach(apply);
  }
  return states;
}

export function parseFacetStateUpdate(
  config: FacetGroups, args: Record<string, unknown>,
): FacetStateChange | null {
  const { group, current, target } = args;
  if (!config.entity || typeof group !== "string" || typeof current !== "string" ||
    typeof target !== "string" || (current && current === target)) return null;
  const members = config.groups.get(group);
  if (!members || [current, target].some((file) => file && !members.some((facet) => facet.file === file))) return null;
  return { entity: config.entity.dirPath, group, current: current || null, target: target || null };
}

export async function renderFacetStates(
  config: FacetGroups, states: ReadonlyMap<string, FacetStateChange>, budget: number, matchText = "",
): Promise<string> {
  if (!config.entity || !config.groups.size) return "";
  const dir = config.entity.dirPath;
  const sections = [
    "【Roleplay facet state】",
    "This table describes the present scene. Prior dialogue, summaries and old tool calls describe earlier moments.",
    "When the story establishes or changes a group, update this table before writing your reply. A target is a transition in progress. On completion only the new facet is current. An established empty position stays empty until the scene establishes a new value.",
  ];
  const details: { heading: string; body: string }[] = [];
  const options: { text: string; matched: boolean }[] = [];
  const lower = matchText.toLowerCase();
  for (const [group, members] of config.groups) {
    const state = states.get(group);
    if (state) sections.push(JSON.stringify({ group, current: state.current, target: state.target }));
    for (const { file, title, keys } of members) {
      options.push({
        text: JSON.stringify({ group, file, title, keys: keys.join(", ").slice(0, 96) }),
        matched: [title, ...keys].some((key) => key && lower.includes(key.toLowerCase())),
      });
    }
    for (const [label, file] of [["Current", state?.current], ["Transition target", state?.target]]) {
      const facet = members.find((member) => member.file === file);
      if (!facet || budget <= 0) continue;
      try {
        const body = parseFrontmatter(await readEntityFile(dir, facet.file)).content.trim();
        const heading = `### ${label} · ${group} · ${facet.title}`;
        if (body) details.push({ heading, body });
      } catch {
        // A concurrent deletion leaves the status row available without a body.
      }
    }
  }
  // Reserve room for both positions and for each active group.
  let room = Math.max(0, budget - details.reduce((used, { heading }) => used + heading.length + 3, 0));
  details.forEach(({ heading, body }, index) => {
    const clipped = body.slice(0, Math.floor(room / (details.length - index)));
    if (clipped) sections.push(`${heading}\n${clipped}`);
    room -= clipped.length;
  });
  sections.push("Available facet files (groups absent from the state table are unestablished):");
  let catalogueRoom = 2400;
  let omitted = false;
  for (const { text } of options.sort((a, b) => Number(b.matched) - Number(a.matched))) {
    if (text.length + 2 > catalogueRoom) {
      omitted = true;
      continue;
    }
    catalogueRoom -= text.length + 2;
    sections.push(text);
  }
  if (omitted) sections.push("Some options are omitted for space. Consult your knowledge-base entry for the other facet files.");
  return sections.join("\n\n");
}

/** Project the draft into this run only, then commit it with the reply. */
export async function beginFacetStateTurn(opts: {
  agent: RoleplayAgent;
  config: FacetGroups;
  turns: readonly SceneTurn[];
  initialFacetStates?: readonly FacetStateChange[];
  history: StreamMessage[];
  question: StreamMessage | undefined;
  budget: number;
  matchText: string;
  signal: AbortSignal;
}) {
  const { agent, config, turns, history, question, budget, matchText, signal } = opts;
  if (!config.groups.size) return null;
  const states = restoreFacetStates(agent, config, turns, opts.initialFacetStates);
  const changes = new Map<string, FacetStateChange>();
  const message: StreamMessage = { role: "user", content: await renderFacetStates(config, states, budget, matchText) };
  const beforeRun = history.length;
  const position = question ? history.indexOf(question) : -1;
  history.splice(position < 0 ? beforeRun : position, 0, message);
  return {
    update: async (args: Record<string, unknown>) => {
      const change = parseFacetStateUpdate(config, args);
      if (!change) return false;
      signal.throwIfAborted();
      states.set(change.group, change);
      changes.set(change.group, change);
      message.content = await renderFacetStates(config, states, budget, matchText);
      signal.throwIfAborted();
      return true;
    },
    changes: () => [...changes.values()],
    dispose: (committed: boolean) => {
      const at = history.indexOf(message);
      if (at >= 0) history.splice(at, 1);
      // On retry the question is reused. Discard failed tool acknowledgements
      // that would otherwise refer to a draft the conversation never committed.
      if (!committed && changes.size) history.splice(beforeRun);
    },
  };
}
