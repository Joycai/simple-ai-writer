/** Narrative state at a particular writing position, see docs/feature/lore/state-groups.md. */
import i18n from "../../i18n";
import { fitStateSources } from "./stateGroupsWindow";
import { runStructuredTask } from "../agent/structured";
import { connOptions, type AiConn } from "../ai/conn";
import { estimateTextTokens } from "../ai/tokenEstimate";
import { inScope, type LoreScope } from "../lore/collections";
import type { LoreIndex } from "../lore/model";
import { digest } from "./embeddingCache";
import { facetKey } from "./loreSelect";
import { knownStateGroups, restoreState, saveState } from "./stateGroupsCache";
import {
  applyJudgement, emptyJudgement, stateOutput, stateSystem, validWitness,
  type Judgement, type Sources, type StateCandidate,
} from "./stateGroupsModel";

export interface StateGroupRequest {
  projectPath: string;
  /** Stable within one narrative/viewpoint, e.g. document path or agent + scene. */
  timeline: string;
  acceptedText: string;
  instruction?: string;
  turnText?: string;
  rewriteText?: string;
  followingText?: string;
  loreIndex: LoreIndex;
  scope?: LoreScope;
  explicitDirs?: readonly string[];
  conn: AiConn;
  signal?: AbortSignal;
  maxChars?: number;
  isCurrent?: () => boolean;
  /** Comparison candidates may read the accepted prefix without updating its checkpoint. */
  persistAcceptedState?: boolean;
}

interface StateGroupResult {
  text: string;
  facetKeys: Set<string>;
  /** Members ever observed on this verified narrative prefix, including the
   * live turn. Only an independently selected member may supply a body. */
  enactedFacetKeys: Set<string>;
  degraded: boolean;
  omitted: boolean;
}

function candidates(args: StateGroupRequest, texts: Sources, known: Set<string>): StateCandidate[] {
  const result: StateCandidate[] = [];
  const target = Object.values(texts).join("\n").toLowerCase();
  const contains = (term: string) => Boolean(term.trim()) && target.includes(term.toLowerCase());
  const explicit = new Set(args.explicitDirs);
  for (const entity of Object.values(args.loreIndex).flat()) {
    if (!entity.stateGroups?.length) continue;
    const pinned = explicit.has(entity.dirPath);
    if (!pinned && !inScope(entity, args.scope ?? null)) continue;
    const named = pinned || [entity.name, ...entity.aliases].some(contains);
    for (const group of entity.stateGroups) {
      const members = entity.facets.filter((facet) => facet.group === group.id);
      const key = JSON.stringify([entity.category, entity.id, group.id]);
      if (!members.length || (!named && !known.has(key) && !members.some((m) => [m.title, ...m.keys].some(contains)))) continue;
      // Scope stable IDs to one entry and keep absolute file paths off the wire.
      result.push({ key, dirPath: entity.dirPath, entity: entity.name, name: group.name,
        description: group.description, members });
    }
  }
  return result;
}

function render(groups: StateCandidate[], result: Judgement, maxChars: number, degraded: boolean): StateGroupResult {
  const facetKeys = new Set<string>();
  const enactedFacetKeys = new Set<string>();
  const lines: string[] = [];
  const reasons: string[] = [];
  const heading = (group: StateCandidate) => [group.entity, group.name].filter(Boolean).join(" / ");
  const addMember = (group: StateCandidate, file: string) => {
    const member = group.members.find((candidate) => candidate.file === file)!;
    if (member.mode !== "manual") facetKeys.add(facetKey(group.dirPath, file));
    return member.title;
  };
  for (const group of groups) {
    const slots = result.states[group.key];
    if (!slots) continue;
    const values = (["before", "now", "will"] as const).map((slot) => {
      const value = slots[slot];
      const slotLabel = i18n.t(`narrativeState.${slot}`);
      if (!value) return slotLabel + "=?";
      const label = addMember(group, value.member);
      reasons.push(`${heading(group)} · ${slotLabel} (${i18n.t(`narrativeState.${value.evidence.source}`)}@${value.evidence.at}) «${value.evidence.quote}»`);
      return slotLabel + "=" + label;
    });
    lines.push(`${heading(group)} · ${values.join(" · ")}`);
  }
  for (const observation of result.witnessed) {
    const group = groups.find((candidate) => candidate.key === observation.group);
    if (group) enactedFacetKeys.add(facetKey(group.dirPath, observation.member));
  }
  for (const ref of result.references) {
    const group = groups.find((candidate) => candidate.key === ref.group)!;
    const label = addMember(group, ref.member);
    lines.push(`${heading(group)} · ${label} (${i18n.t(`narrativeState.${ref.purpose}`)}) · «${ref.evidence.quote}»`);
  }
  let text = "";
  let omitted = false;
  for (const line of new Set([...lines, ...reasons])) {
    const addition = (text ? "\n" : "") + line;
    if (text.length + addition.length <= maxChars) text += addition;
    else omitted = true;
  }
  return { text, facetKeys, enactedFacetKeys, omitted, degraded };
}

function checkActive(args: StateGroupRequest) {
  if (args.signal?.aborted || args.isCurrent?.() === false) {
    throw new DOMException("Narrative context changed or request cancelled", "AbortError");
  }
}

// Identical draft requests can share the result. Temporary instructions and turns stay in
// this bounded memory cache only; the persistent checkpoint contains accepted events alone.
const recentRequests = new Map<string, { value: Judgement; degraded: boolean }>();
function rememberRequest(key: string, value: Judgement, degraded: boolean) {
  if (recentRequests.size >= 16) recentRequests.delete(recentRequests.keys().next().value!);
  recentRequests.set(key, { value, degraded });
}

export async function prepareStateGroups(args: StateGroupRequest): Promise<StateGroupResult> {
  checkActive(args);
  const texts: Sources = { accepted: args.acceptedText, instruction: args.instruction ?? "",
    rewrite: args.rewriteText ?? "", following: args.followingText ?? "", turn: args.turnText ?? "" };
  const maxChars = args.maxChars ?? 2_000;
  let baseline = emptyJudgement();
  if (!Object.values(args.loreIndex).some((entries) => entries.some((entry) => entry.stateGroups?.length))) {
    return render([], baseline, maxChars, false);
  }
  const known = await knownStateGroups(args.projectPath, args.timeline, texts.accepted);
  checkActive(args);
  const groups = candidates(args, texts, known.keys);
  if (!groups.length) return render(groups, baseline, maxChars, false);
  try {
    const conn = connOptions(args.conn);
    const windowTokens = conn.contextSize ?? 8192;
    const outputTokens = Math.min(conn.maxOutput ?? 2048, 2048, Math.max(64, Math.floor(windowTokens / 4)));
    // Includes format instructions, provider-side schema descriptions, separators and message overhead.
    const frameTokens = estimateTextTokens(stateSystem + JSON.stringify(stateOutput) + (conn.prefix ?? "")) + 200;
    const available = windowTokens - outputTokens - frameTokens;
    if (available < 128) return render(groups, baseline, maxChars, true);
    const nearby = (texts.accepted.slice(-4000) + texts.turn + texts.instruction + texts.rewrite.slice(0, 500)).toLowerCase();
    const rank = (group: StateCandidate) => {
      const terms = [group.entity, ...group.members.flatMap((member) => [member.title, ...member.keys])];
      const proximity = Math.max(-1, ...terms.filter(Boolean).map((term) => nearby.lastIndexOf(term.toLowerCase())));
      return (args.explicitDirs?.includes(group.dirPath) ? nearby.length + 1 : 0) + proximity;
    };
    const ranked = groups.map((candidate) => ({ candidate, rank: rank(candidate) })).sort((a, b) => b.rank - a.rank);
    const relevant: StateCandidate[] = [];
    let rosterTokens = 0;
    const describe = (group: StateCandidate) => ({
      group: group.key, entity: group.entity, name: group.name, meaning: group.description,
      members: group.members.map((member) => ({
        member: member.file, name: member.title, keywords: member.keys,
        summary: member.mode === "manual" ? undefined : member.summary,
      })),
    });
    for (const { candidate } of ranked) {
      const cost = estimateTextTokens(JSON.stringify(describe(candidate))) + 1;
      if (rosterTokens + cost <= available / 2) {
        rosterTokens += cost;
        relevant.push(candidate);
      }
    }
    if (!relevant.length) return render(groups, baseline, maxChars, true);
    // Changing mention order only affects budget selection. Identical rosters reuse checkpoints.
    relevant.sort((a, b) => a.key.localeCompare(b.key));
    const pruned = relevant.length !== groups.length;
    const roster = relevant.map(describe);
    // Earlier checkpoints could discard a member explicitly named by an end event.
    const [rosterHash, version] = await Promise.all([digest(JSON.stringify([5, roster])), digest(texts.accepted)]);
    const requestKey = await digest(JSON.stringify([args.projectPath, args.timeline, rosterHash, version,
      texts.turn, texts.instruction, texts.rewrite, texts.following, args.conn.provider.id, args.conn.model.id, available, pruned,
      args.persistAcceptedState !== false]));
    const recent = recentRequests.get(requestKey);
    checkActive(args);
    if (recent) return render(relevant, recent.value, maxChars, recent.degraded);
    let prior = await restoreState(args.projectPath, args.timeline, rosterHash, texts.accepted, relevant);
    // A larger window can replace a previously partial checkpoint with full coverage.
    if (prior.readFrom && estimateTextTokens(JSON.stringify(texts)) + rosterTokens + 64 <= available) {
      prior = { length: 0, readFrom: 0, value: emptyJudgement() };
    }
    baseline = prior.value;
    const witnessed = new Set(baseline.witnessed.map((item) => JSON.stringify([item.group, item.member])));
    for (const { value: item, end } of known.witnesses) {
      if (!validWitness(item, relevant, texts.accepted, end)) continue;
      const key = JSON.stringify([item.group, item.member]);
      if (!witnessed.has(key)) {
        baseline.witnessed.push(item);
        witnessed.add(key);
      }
    }
    checkActive(args);
    const delta = { ...texts, accepted: texts.accepted.slice(prior.length) };
    if (!Object.values(delta).some((text) => text.trim())) return render(relevant, baseline, maxChars, pruned || prior.readFrom > 0);
    const priorStates = Object.entries(baseline.states).map(([group, slots]) => ({
      group, before: slots.before?.member, now: slots.now?.member, will: slots.will?.member,
    }));
    const header = { groups: roster, priorStates, priorContext: texts.accepted.slice(Math.max(0, prior.length - 256), prior.length) };
    const sourceBudget = available - estimateTextTokens(JSON.stringify(header)) - 16;
    if (sourceBudget < 64) return render(relevant, baseline, maxChars, true);
    const fit = fitStateSources(delta, prior.length, sourceBudget);
    // Nothing may carry across an unread gap: the character may have changed there.
    // A partial checkpoint still verifies the complete prefix hash and records where evidence starts.
    const gap = fit.offsets.accepted > prior.length;
    const readFrom = gap ? fit.offsets.accepted : prior.readFrom;
    if (gap) {
      // The gap invalidates the current scene, but the already verified
      // observations before it remain things this viewpoint has witnessed.
      baseline = { ...emptyJudgement(), witnessed: baseline.witnessed };
      header.priorStates = [];
      header.priorContext = "";
    }
    const degraded = pruned || fit.shortened || readFrom > 0;
    const userContent = JSON.stringify({ ...header, sources: fit.texts });
    const json = await runStructuredTask({
      ...conn, maxTokens: outputTokens, accounting: { projectPath: args.projectPath, model: args.conn.model, task: "narrative-state" },
      systemPrompt: stateSystem, outputTool: stateOutput,
      toolInstruction: "Submit your findings once with read_narrative_states.",
      jsonInstruction: 'Respond only with {"events":[{"group":"...","action":"...","member":"...","from":"","source":"...","quote":"...","purpose":"..."}]}.',
      userContent, signal: args.signal,
    });
    checkActive(args);
    const { accepted, current } = applyJudgement(JSON.parse(json), relevant, baseline, fit.texts, fit.offsets);
    if (fit.texts.accepted.length > 0 && args.persistAcceptedState !== false) {
      await saveState(args.projectPath, args.timeline, rosterHash, texts.accepted, version, readFrom, accepted);
    }
    checkActive(args);
    rememberRequest(requestKey, current, degraded);
    return render(relevant, current, maxChars, degraded);
  } catch (error) {
    checkActive(args);
    if (error instanceof Error && error.name === "AbortError") throw error;
    return render(groups, baseline, maxChars, true);
  }
}
