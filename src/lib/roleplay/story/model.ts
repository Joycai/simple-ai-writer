/**
 * Domain types, ID validation, and bounded-orchestration constants for
 * Theater Story Mode (`.ai-writer/roleplay/stories/`).
 */

import type { FacetStateChange, KnowledgePoolEntry, RoleKnowledgeConfig } from "../model";

export const MAX_AUTO_TURNS = 10;
export const DEFAULT_AUTO_TURNS = 3;
export const MAX_DIRECTOR_BEATS = 8;

const STORY_ID_RE = /^st-[a-z0-9-]{1,60}$/;
const NODE_ID_RE = /^tn-[a-z0-9-]{1,60}$/;
const CAST_ID_RE = /^sc-[a-z0-9-]{1,60}$/;
const SCENE_ID_RE = /^sn-[a-z0-9-]{1,60}$/;
const PLAN_ID_RE = /^dp-[a-z0-9-]{1,60}$/;

export function isValidStoryId(id: string): boolean {
  return STORY_ID_RE.test(id);
}

export function isValidNodeId(id: string): boolean {
  return NODE_ID_RE.test(id);
}

export function isValidCastId(id: string): boolean {
  return CAST_ID_RE.test(id);
}

export function isValidSceneId(id: string): boolean {
  return SCENE_ID_RE.test(id);
}

export function isValidPlanId(id: string): boolean {
  return PLAN_ID_RE.test(id);
}

function prefixedId(prefix: string, now: number, rand: number): string {
  const stamp = now.toString(36);
  const suffix = Math.floor(rand * 36 ** 4).toString(36).padStart(4, "0");
  return `${prefix}-${stamp}-${suffix}`;
}

export function generateStoryId(now: number, rand: number): string {
  return prefixedId("st", now, rand);
}

export function generateNodeId(now: number, rand: number): string {
  return prefixedId("tn", now, rand);
}

export function generateCastId(now: number, rand: number): string {
  return prefixedId("sc", now, rand);
}

export function generateSceneId(now: number, rand: number): string {
  return prefixedId("sn", now, rand);
}

export function generatePlanId(now: number, rand: number): string {
  return prefixedId("dp", now, rand);
}

export function clampAutoTurnLimit(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AUTO_TURNS;
  return Math.max(1, Math.min(MAX_AUTO_TURNS, Math.round(value)));
}

export interface StorySharedKnowledge {
  /** Optional shared background premise known by all participating AI actors. */
  premise: string;
  /** Optional shared public notes/rules visible to all participating AI actors. */
  notes: string;
  /** Optional shared lore pool entries visible to all participating AI actors (read-only). */
  pool: KnowledgePoolEntry[];
}

export function emptySharedKnowledge(): StorySharedKnowledge {
  return { premise: "", notes: "", pool: [] };
}

export interface StoryDirectorConfig {
  /** Null = follow global activeModelId. */
  modelId: string | null;
  /** Optional pacing/style direction for the built-in Director agent. */
  instruction: string;
}

export function defaultDirectorConfig(): StoryDirectorConfig {
  return { modelId: null, instruction: "" };
}

export interface StoryMeta {
  id: string;
  title: string;
  sharedKnowledge: StorySharedKnowledge;
  director?: StoryDirectorConfig;
  cursorNodeId: string | null;
  activeSceneId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineNode {
  id: string;
  label: string;
  summary: string;
  status: "planned" | "active" | "settled";
}

export interface StoryCastMember {
  id: string;
  control: "agent" | "player";
  name: string;
  primaryDirPath: string | null;
  /** Private lore knowledge pool; undefined for player roles. */
  knowledge?: RoleKnowledgeConfig;
  /** Null = follow global activeModelId. */
  modelId: string | null;
  /** Story-scoped memory area under `.ai-writer/roleplay/stories/<storyId>/areas/`. */
  areaId: string | null;
  /** Optional origin id when copy-imported from 1:1 Theater (provenance only). */
  sourceAgentId?: string;
  /** Stored in `cast/<castId>/agent.md`; mirrored in memory for UI edits. */
  personaInstruction: string;
  createdAt: number;
  updatedAt: number;
}

export interface SceneInteractionConfig {
  autoInteract: boolean;
  /** Bounded to 1..MAX_AUTO_TURNS and re-read live at each orchestration step. */
  autoTurnLimit: number;
  fallbackMode: "pause" | "heuristic" | "director";
  routerModelId: string | null;
}

export function defaultSceneInteraction(): SceneInteractionConfig {
  return {
    autoInteract: true,
    autoTurnLimit: DEFAULT_AUTO_TURNS,
    fallbackMode: "pause",
    routerModelId: null,
  };
}

export interface StoryScene {
  id: string;
  title: string;
  timelineNodeId: string;
  premise: string;
  goal: string;
  status: "draft" | "active" | "settled" | "discarded";
  castIds: string[];
  interaction: SceneInteractionConfig;
  staleUpstream?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Only open scenes can change what happened. Reading a closed scene,
 * acknowledging stale upstream context and using an existing transition remain available. */
export function isSceneEditable(status: StoryScene["status"] | undefined): boolean {
  return status === "draft" || status === "active";
}

export interface StoriesIndex {
  activeStoryId: string | null;
  order: string[];
}

export interface StoryFile {
  meta: StoryMeta;
  cast: StoryCastMember[];
}

export interface TimelineFile {
  nodes: TimelineNode[];
  scenes: StoryScene[];
}

export interface StorySummary {
  id: string;
  title: string;
  updatedAt: number;
  castCount: number;
  sceneCount: number;
}

export type TurnVisibility = "public" | { only: string[] };

export interface StoryTurn {
  index: number;
  kind: "dialogue" | "director" | "system";
  actorId: string | null;
  actorName: string;
  controlledBy: "agent" | "author";
  visibility: TurnVisibility;
  targetActorIds?: string[];
  systemEvent?: { type: "enter" | "leave" | "beat"; actorId?: string };
  at: number;
  text: string;
  replyTo?: number;
  facetStates?: FacetStateChange[];
}

export type PlayerStance =
  | { mode: "director"; targetCastId?: string | null }
  | { mode: "player-role"; playerCastId: string }
  | { mode: "takeover"; castId: string };

export type DirectorBeatKind = "narration" | "cast-change" | "interact" | "transition";

export type DirectorBeatStatus = "pending" | "active" | "done" | "skipped" | "blocked-player";

export interface DirectorBeat {
  id: string;
  kind: DirectorBeatKind;
  title: string;
  detail: string;
  status: DirectorBeatStatus;
  targetCastIds?: string[];
  enterCastIds?: string[];
  leaveCastIds?: string[];
  maxTurns?: number;
  directorCue?: string;
  turnsExecuted?: number;
  producedTurnIndices?: number[];
}

export type DirectorPlanStatus = "draft" | "running" | "paused" | "completed";

export interface TransitionSuggestion {
  nextSceneTitle: string;
  nextScenePremise: string;
  suggestedCastIds: string[];
  suggestSettleCurrent: boolean;
}

export interface StoryDirectorPlan {
  id: string;
  sceneId: string;
  authorIdea: string;
  approach: string;
  status: DirectorPlanStatus;
  beats: DirectorBeat[];
  transitionSuggestion?: TransitionSuggestion | null;
  createdAt: number;
  updatedAt: number;
}

