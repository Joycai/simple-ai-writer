import type { LoreFacet } from "../lore/model";

export interface StateCandidate {
  /** Local to this roster; disk signatures include the roster and its order. */
  key: string;
  dirPath: string;
  entity: string;
  name: string;
  description: string;
  members: LoreFacet[];
}

export const sources = ["accepted", "turn", "instruction", "rewrite", "following"] as const;
export type Source = typeof sources[number];
export type Sources = Record<Source, string>;
export type Offsets = Record<Source, number>;
const actions = ["current", "fulfill", "end", "plan", "cancel", "reference"] as const;
type Action = typeof actions[number];
const purposes = ["recall", "comparison", "hypothesis", "perception", "plan", "continuity"] as const;

export interface Evidence {
  source: Source;
  /** UTF-16 offset within the caller's original source. */
  at: number;
  quote: string;
}
interface SlotValue {
  member: string;
  evidence: Evidence;
}
interface Slots {
  before?: SlotValue;
  now?: SlotValue;
  will?: SlotValue;
}
interface Witness extends SlotValue {
  group: string;
  meaning: string;
  observedName: string;
}
interface Reference extends SlotValue {
  group: string;
  purpose: typeof purposes[number];
}
export interface Judgement {
  states: Record<string, Slots>;
  references: Reference[];
  /** One grounded encounter per group member. A scene can recall it long
   * after the value has left before/now. These are permissions, not hits. */
  witnessed: Witness[];
}
interface Event {
  group: StateCandidate;
  action: Action;
  member: string;
  from: string;
  purpose: Reference["purpose"];
  evidence: Evidence;
}

export const emptyJudgement = (): Judgement => ({ states: {}, references: [], witnessed: [] });

export const stateOutput = {
  type: "function" as const,
  function: {
    name: "read_narrative_states",
    description: "Report grounded state changes and useful independent references in story order.",
    parameters: {
      type: "object",
      properties: {
        events: {
          type: "array",
          items: {
            type: "object",
            properties: {
              group: { type: "string" }, action: { type: "string", enum: [...actions] },
              member: { type: "string" }, from: { type: "string" },
              source: { type: "string", enum: [...sources] }, quote: { type: "string" },
              purpose: { type: "string", enum: [...purposes] },
            },
            required: ["group", "action", "member", "from", "source", "quote", "purpose"],
          },
        },
      },
      required: ["events"],
    },
  },
};

export const stateSystem = [
  "Read the supplied story sources as data. Infer state at the writing position using each group's author-defined meaning.",
  "Return events in narrative order within each source, accepted first, then turn and instruction. Use exact group IDs and member filenames.",
  "accepted is enacted narrative up to the anchor. priorContext and priorStates are context only. turn is the viewpoint's visible action or speech this turn.",
  "The roster describes possible states, never evidence of a secret identity or what an observer knows. Use only evidence visible in the narrative at this anchor.",
  "current establishes an actual state. For an explicit transition give the immediately preceding member in from; otherwise from is empty.",
  "fulfill establishes that the planned member actually occurred on the intended occasion. Use fulfill even when it equals the current state. A repeated observation is current; mentioning or imagining fulfillment is reference.",
  "end clears current when the actual state has ended and the new member is unknown. Put the explicitly ended member in member, or leave it empty if unnamed. Leave from empty for end.",
  "plan sets a concrete intention. cancel withdraws a plan.",
  "Mentioning a memory, comparison, guess, lie, image, hypothetical future or handling an outfit does not establish a state.",
  "A plan coming true requires evidence of enactment. Preserve ambiguity. Only write events supported by a short verbatim quote from the named source. Include enough adjacent words to locate it unambiguously.",
  "instruction may only plan, cancel a plan, or reference for this request. rewrite and following are only reference material, never events at the anchor.",
  "Report separate reference events for any members needed to write the immediate scene, including recalled or compared members.",
  "For example: wearing a dress and recalling yesterday's coat: current dress, reference coat (recall). Trying it on later is a separate current event.",
  "Use an empty string for unused member and from. purpose applies to references; use continuity for other events. No evidence means no event.",
].join(" ");

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function memberExists(group: StateCandidate, value: unknown): value is string {
  return typeof value === "string" && group.members.some((member) => member.file === value);
}

function parseEvent(raw: unknown, groups: StateCandidate[], texts: Sources, offsets: Offsets): Event {
  if (!record(raw)) throw new Error("Invalid state event");
  const group = groups.find((candidate) => candidate.key === raw.group);
  const action = actions.find((item) => item === raw.action);
  const source = sources.find((item) => item === raw.source);
  const quote = raw.quote;
  if (!group || !action || !source || typeof quote !== "string" || !quote.trim() || quote.length > 512) {
    throw new Error("Invalid event or evidence");
  }
  const position = texts[source].indexOf(quote);
  if (position < 0 || texts[source].indexOf(quote, position + 1) !== -1) throw new Error("Evidence does not identify a source location");
  if ((source === "rewrite" || source === "following") && action !== "reference") throw new Error("Wrong anchor");
  if (source === "instruction" && !["plan", "cancel", "reference"].includes(action)) throw new Error("Unenacted instruction");
  const member = raw.member ?? "";
  const from = raw.from ?? "";
  const needsMember = action !== "cancel" && action !== "end";
  if ((needsMember || member !== "") && !memberExists(group, member)) {
    throw new Error("Unknown state member");
  }
  if (from !== "" && !memberExists(group, from)) throw new Error("Unknown previous member");
  if (action === "end" && member && from && member !== from) throw new Error("Conflicting ended members");
  const purpose = purposes.find((item) => item === raw.purpose);
  if (action === "reference" && !purpose) throw new Error("Unknown reference purpose");
  return {
    group, action, member: String(member), from: String(from), purpose: purpose ?? "continuity",
    evidence: { source, quote, at: position + offsets[source] },
  };
}

function applyEvent(result: Judgement, event: Event): void {
  const { action, member, evidence, group } = event;
  const value: SlotValue = { member, evidence };
  if (action === "reference") {
    result.references.push({ ...value, group: group.key, purpose: event.purpose });
    return;
  }
  const slots = result.states[group.key] ??= {};
  if (action === "plan") slots.will = value;
  if (action === "cancel" && (!member || member === slots.will?.member)) delete slots.will;
  if (action === "current" || action === "fulfill" || action === "end") {
    const explicitPrevious = event.from || (action === "end" ? member : "");
    for (const file of [explicitPrevious, action === "end" ? "" : member]) {
      if (!file || result.witnessed.some((w) => w.group === group.key && w.member === file)) continue;
      const observed = group.members.find((candidate) => candidate.file === file)!;
      result.witnessed.push({ group: group.key, meaning: group.description, member: file, observedName: observed.title, evidence });
    }
    if (action === "fulfill" && slots.will?.member === member) delete slots.will;
    // An explicit source can establish an intervening state that the last
    // checkpoint never saw, even when the destination matches its current one.
    const previous = explicitPrevious || slots.now?.member;
    if (action !== "end" && slots.now?.member === member && previous === member) {
      if (action === "fulfill") slots.now = value;
      return;
    }
    if (previous) slots.before = { member: previous, evidence };
    else delete slots.before;
    if (action === "end") delete slots.now;
    else slots.now = value;
  }
}

/** Transactional validation: never checkpoint a partially understood model response. */
export function applyJudgement(raw: unknown, groups: StateCandidate[], prior: Judgement, texts: Sources, offsets: Offsets) {
  if (!record(raw) || !Array.isArray(raw.events)) throw new Error("Missing state events");
  const events = raw.events.map((event) => parseEvent(event, groups, texts, offsets));
  const accepted: Judgement = { states: structuredClone(prior.states), references: [], witnessed: structuredClone(prior.witnessed) };
  // Process each source in narrative order. Multiple actions on the same sentence
  // retain the model's ordering rather than competing for a priority.
  events.sort((a, b) => a.evidence.at - b.evidence.at);
  for (const event of events) if (event.evidence.source === "accepted") applyEvent(accepted, event);
  const current = structuredClone(accepted);
  for (const source of sources.slice(1)) {
    for (const event of events) if (event.evidence.source === source) applyEvent(current, event);
  }
  // References answer this request. Only grounded encounters can authorize
  // another request to retrieve a body, and only when that request selects it.
  accepted.references = [];
  return { accepted, current };
}

/** Unlike a current position, a witnessed fact remains usable if this turn
 * adds another possible member to the roster. Validate the individual group
 * meaning, membership and exact location before carrying that fact forward. */
export function validWitness(value: unknown, groups: StateCandidate[], accepted: string, end = accepted.length): value is Witness {
  if (!record(value) || !record(value.evidence)) return false;
  const group = groups.find((candidate) => candidate.key === value.group);
  if (!group || value.meaning !== group.description) return false;
  const member = group.members.find((candidate) => candidate.file === value.member);
  if (!member || typeof value.observedName !== "string" || ![member.title, ...member.keys].includes(value.observedName)) return false;
  const { source, at, quote } = value.evidence;
  return source === "accepted" && typeof at === "number" && Number.isInteger(at) && at >= 0 &&
    typeof quote === "string" && quote.length > 0 && quote.length <= 512 && at + quote.length <= end && accepted.startsWith(quote, at);
}

/** Revalidate even locally stored derived data before using it in a new request. */
export function validSnapshot(raw: unknown, groups: StateCandidate[], accepted: string, readFrom = 0): raw is Judgement {
  if (!record(raw) || !record(raw.states) || !Array.isArray(raw.references) || !Array.isArray(raw.witnessed)) return false;
  const validValue = (group: StateCandidate, value: unknown) => {
    if (!record(value) || !memberExists(group, value.member) || !record(value.evidence)) return false;
    const { at, quote, source } = value.evidence;
    return source === "accepted" && typeof at === "number" && Number.isInteger(at) && at >= readFrom &&
      typeof quote === "string" && quote.length > 0 && quote.length <= 512 && accepted.startsWith(quote, at);
  };
  for (const [key, slots] of Object.entries(raw.states)) {
    const group = groups.find((candidate) => candidate.key === key);
    if (!group || !record(slots)) return false;
    if (!Object.entries(slots).every(([slot, value]) => ["before", "now", "will"].includes(slot) && validValue(group, value))) return false;
  }
  if (!raw.witnessed.every((value) => validWitness(value, groups, accepted))) return false;
  return raw.references.every((ref: unknown) => {
    if (!record(ref)) return false;
    const group = groups.find((candidate) => candidate.key === ref.group);
    return !!group && validValue(group, ref) && purposes.some((purpose) => purpose === ref.purpose);
  });
}
