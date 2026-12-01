import { withImageFamily } from "../lib/ai/imageFamily";
/**
 * One conversational image session: an initial generation, then edits on top,
 * each producing candidates the author picks between.
 *
 * The chain is a **tree, not a line** — authors routinely go back two rounds
 * and branch off in another direction — so every turn records the turn it came
 * from and the candidate it started from.
 *
 * Provider differences are flattened here rather than in the client: Gemini
 * carries the input image natively, the OpenAI protocol needs a different
 * endpoint, and an endpoint that cannot edit at all is served by regenerating
 * from the accumulated instructions. Which of those happened is recorded on
 * the turn, because an author who asked to change the hair and silently got a
 * brand-new picture deserves to be told why.
 */

import { create } from "zustand";
import { nanoid } from "nanoid";

import { generateImage, imageConnOf, imageModelFallbackFailure, isEditUnsupportedError, type ImageResult } from "../lib/ai/image";
import { validateImageSelection, type ImageSizingMode } from "../lib/ai/imageDialects";
import { imageCostFor, type Model, type Provider } from "../lib/ai/configDb";
import type { ResolvedModelGroup } from "../lib/ai/conn";
import { effectiveImageRoute } from "../lib/ai/imageRoute";
import { runModelGroup } from "../lib/ai/modelGroupRun";
import type { ModelGroupAttempt } from "../lib/ai/types";
import { loadApiKey } from "../lib/keyStore";
import i18n from "../i18n";
import { imageForModel } from "../lib/image/normalize";
import { imageRequestParams, imageSelectedSpec, inputImageSize, recordImageUsage, settleImageResult } from "../lib/image";
import { discardSession, sweepScratch, writeCandidates } from "../lib/image/session";

/** One calibration verdict attached to a turn (lib/image/calibrate.ts). */
interface TurnReview {
  passCount: number;
  total: number;
  /** The criteria that failed, verbatim — what the author reads. */
  failed: string[];
}

interface ImageTurn {
  id: string;
  /** The turn this one edits. Null for the opening generation. */
  parentId: string | null;
  /** Root: the full prompt sent. Child: the author's edit instruction. */
  instruction: string;
  /** Scratch-file paths of this turn's candidates, in the order returned. */
  candidates: string[];
  /** Which candidate the author is looking at, and which an edit builds on. */
  chosen: number;
  /**
   * True when this turn asked for an edit but got a regeneration, because the
   * endpoint has no edit support. The picture will not resemble its parent.
   */
  degraded: boolean;
  groupResponse?: { modelId: string; modelName: string; size?: string; aspect?: string; estimatedCost: number };
  /** Model commentary, when the provider returned any. */
  text?: string;
  /** Calibration verdict, when this turn was a calibration round. */
  review?: TurnReview;
}

/** Everything a run needs that lives outside this store. */
export interface RunContext {
  projectPath: string;
  model: Model;
  provider: Provider;
  apiKey: string;
  modelGroup?: ResolvedModelGroup;
  modelGroupCursor?: { index: number };
  /**
   * The author's raw framing choices — resolved into wire fields per call by
   * `imageRequestParams`, because an edit and a generation resolve
   * differently on several dialects (see ImageDialectSpec.params).
   */
  aspect?: string;
  /** Explicit pixel dimensions, used only in exact sizing mode. */
  size?: string;
  /** Resolution tier from the model's dialect ("1K"/"2K"/"4K"…). */
  sizingMode?: ImageSizingMode;
  resolution?: string;
  /** Quality tier from the model's dialect ("low"/"medium"/"high"). */
  quality?: string;
  /**
   * Negative prompt, comfyui-routed models only — the one wire with a field
   * for it. Cloud routes keep receiving it folded into the prompt string by
   * the modal (specToPrompt), so this stays unset there.
   */
  negative?: string;
  negativeInPrompt?: boolean;
  n?: number;
  signal?: AbortSignal;
}

interface ImageSessionState {
  sessionId: string | null;
  turns: ImageTurn[];
  /** The turn on screen; edits branch from it. */
  currentId: string | null;
  running: boolean;
  preview: string | null;
  error: string | null;
  modelAttempts: ModelGroupAttempt[];
  /**
   * Identity of the run that owns the current state.
   *
   * Closing the modal is `abort(); void end(...)` — neither awaited — so a
   * request that resolves in that window used to write its candidates back
   * into the scratch directory `end` had just deleted (recreating it), then
   * `set` a turn belonging to a destroyed session into state. Every write-back
   * below is gated on this still matching.
   */
  runToken: number;

  /** Start a fresh session, discarding whatever the last one left behind. */
  begin: (projectPath: string) => Promise<string>;
  /**
   * A generation. By default it replaces the chain (the author's 重新生成);
   * `append` chains it under the current turn instead — how a calibration
   * round joins the same tree the manual rounds live in.
   */
  generate: (ctx: RunContext, prompt: string, opts?: { append?: boolean }) => Promise<void>;
  /** Edit the current turn's chosen candidate. */
  edit: (ctx: RunContext, instruction: string) => Promise<void>;
  /** Attach a calibration verdict to a turn after its review lands. */
  annotateTurn: (turnId: string, review: TurnReview) => void;
  /** Look at another turn — this is what branching off an earlier round is. */
  goTo: (turnId: string) => void;
  /** Pick a different candidate within a turn. */
  choose: (turnId: string, index: number) => void;
  /** Drop the scratch files and clear the chain. */
  end: (projectPath: string) => Promise<void>;

  /** The turn currently on screen, or null. */
  currentTurn: () => ImageTurn | null;
  /** Path of the candidate an edit would start from. */
  currentImagePath: () => string | null;
  /** Root prompt plus every edit instruction down to `turnId`, oldest first. */
  instructionChain: (turnId: string | null) => { prompt: string; edits: string[] };
}

/** Monotonic run identity — see ImageSessionState.runToken. */
let runSeq = 0;

export const useImageStore = create<ImageSessionState>((set, get) => ({
  sessionId: null,
  turns: [],
  currentId: null,
  running: false,
  preview: null,
  error: null,
  modelAttempts: [],
  runToken: 0,

  begin: async (projectPath) => {
    const existing = get().sessionId;
    if (existing && projectPath) await discardSession(projectPath, existing);
    const sessionId = nanoid(8);
    // Bumping the token orphans anything still in flight from the old session:
    // there is no controller to abort here, so this is what stops its result
    // from landing in the new one.
    set({ sessionId, turns: [], currentId: null, error: null, modelAttempts: [], preview: null, running: false, runToken: ++runSeq });
    // Clear anything a crashed or force-closed run left in the scratch root.
    if (projectPath) void sweepScratch(projectPath, sessionId);
    return sessionId;
  },

  generate: async (ctx, prompt, opts) => {
    ctx = { ...ctx, model: withImageFamily(ctx.model) };
    const sessionId = get().sessionId ?? (await get().begin(ctx.projectPath));
    // Resolved before the await: the parent must be the turn on screen when
    // the round started, not whatever the state holds when the result lands.
    const parent = opts?.append ? get().currentTurn() : null;
    const token = ++runSeq;
    set({ runToken: token, running: true, preview: null, error: null, modelAttempts: [] });
    try {
      const { result, connection } = await runImageCandidates(ctx, token, false, (candidate, onDelivered) =>
        callModel(candidate, token, prompt, [], onDelivered));
      if (get().runToken !== token) return void bill(connection, "image-gen", result);
      const turn = await materialize(connection, sessionId, {
        parentId: parent?.id ?? null,
        instruction: prompt,
        degraded: false,
      }, result);
      if (get().runToken !== token) return;
      set((s) => ({ turns: parent ? [...s.turns, turn] : [turn], currentId: turn.id }));
    } catch (e) {
      if ((e as Error).name !== "AbortError" && get().runToken === token) set({ error: messageOf(e) });
    } finally {
      if (get().runToken === token) set({ running: false, preview: null });
    }
  },

  edit: async (ctx, instruction) => {
    ctx = { ...ctx, model: withImageFamily(ctx.model) };
    const { sessionId, currentId } = get();
    const parent = get().currentTurn();
    if (!sessionId || !parent) return;
    const token = ++runSeq;
    set({ runToken: token, running: true, preview: null, error: null, modelAttempts: [] });
    try {
      const sourcePath = get().currentImagePath();
      const source = sourcePath ? (await imageForModel(sourcePath)).dataUrl : null;
      if (get().runToken !== token || ctx.signal?.aborted) return;
      const chain = get().instructionChain(currentId);
      // The prompt a regeneration would need: the original brief with every
      // instruction since folded in, so a fallback still lands near the
      // picture the author has been steering toward.
      const accumulated = [chain.prompt, ...chain.edits, instruction].join("\n");

      let result: ImageResult;
      let degraded = false;
      let connection = ctx;
      if (ctx.modelGroup) {
        ({ result, connection } = await runImageCandidates(ctx, token, !!source, (candidate, onDelivered) => {
          const comfy = candidate.model.caps?.route === "comfyui";
          return callModel(candidate, token, source && !comfy ? instruction : accumulated, source ? [source] : [], onDelivered);
        }));
        degraded = !source;
      } else if (!source || ctx.model.caps?.edit === false) {
        // Declared incapable — don't spend a call proving it.
        result = await callModel(ctx, token, accumulated, []);
        degraded = true;
      } else {
        try {
          // ComfyUI carries the image but not the conversation: an SD prompt
          // describes the *result*, it doesn't follow instructions — "把头发改
          // 成银色" alone as the whole positive prompt draws hair and nothing
          // else. So the img2img call gets the accumulated description; the
          // conversational providers keep getting just the delta.
          const comfy = ctx.model.caps?.route === "comfyui";
          result = await callModel(ctx, token, comfy ? accumulated : instruction, [source]);
        } catch (err) {
          if (!isEditUnsupportedError(err) || get().runToken !== token || ctx.signal?.aborted) throw err;
          result = await callModel(ctx, token, accumulated, []);
          degraded = true;
        }
      }

      if (get().runToken !== token) return void bill(connection, "image-edit", result);
      const turn = await materialize(connection, sessionId, {
        parentId: parent.id,
        instruction,
        degraded,
      }, result);
      if (get().runToken !== token) return;
      set((s) => ({ turns: [...s.turns, turn], currentId: turn.id }));
    } catch (e) {
      if ((e as Error).name !== "AbortError" && get().runToken === token) set({ error: messageOf(e) });
    } finally {
      if (get().runToken === token) set({ running: false, preview: null });
    }
  },

  goTo: (turnId) => set({ currentId: turnId }),

  annotateTurn: (turnId, review) =>
    set((s) => ({
      turns: s.turns.map((t) => (t.id === turnId ? { ...t, review } : t)),
    })),

  choose: (turnId, index) =>
    set((s) => ({
      turns: s.turns.map((t) => (t.id === turnId ? { ...t, chosen: index } : t)),
    })),

  end: async (projectPath) => {
    const { sessionId } = get();
    // Retire the token *first*: `end` is called without being awaited while a
    // request may still be in flight, and the discard below is what that
    // request would otherwise undo by recreating the directory.
    set({ sessionId: null, turns: [], currentId: null, error: null, modelAttempts: [], preview: null, running: false, runToken: ++runSeq });
    if (sessionId && projectPath) await discardSession(projectPath, sessionId);
  },

  currentTurn: () => {
    const { turns, currentId } = get();
    return turns.find((t) => t.id === currentId) ?? null;
  },

  currentImagePath: () => {
    const turn = get().currentTurn();
    return turn?.candidates[turn.chosen] ?? null;
  },

  instructionChain: (turnId) => {
    const { turns } = get();
    const path: ImageTurn[] = [];
    let cursor = turns.find((t) => t.id === turnId) ?? null;
    while (cursor) {
      path.unshift(cursor);
      cursor = cursor.parentId ? turns.find((t) => t.id === cursor!.parentId) ?? null : null;
    }
    const [root, ...rest] = path;
    return { prompt: root?.instruction ?? "", edits: rest.map((t) => t.instruction) };
  },
}));

// ─── helpers ─────────────────────────────────────────────────────────────────

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function runImageCandidates(
  ctx: RunContext,
  token: number,
  edit: boolean,
  request: (candidate: RunContext, onDelivered?: () => void) => Promise<ImageResult>,
): Promise<{ result: ImageResult; connection: RunContext }> {
  if (!ctx.modelGroup) return { result: await request(ctx), connection: ctx };
  return runModelGroup(ctx.modelGroup, async ({ model, provider }, _index, markDelivered) => {
    if (useImageStore.getState().runToken !== token) throw new DOMException("Aborted", "AbortError");
    const connection = { ...ctx, model: withImageFamily(model), provider, apiKey: (await loadApiKey(provider.id)) ?? "" };
    if (useImageStore.getState().runToken !== token || ctx.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return { result: await request(connection, markDelivered), connection };
  }, {
    signal: ctx.signal,
    cursor: ctx.modelGroupCursor,
    shouldRetry: (error) => imageModelFallbackFailure(error, edit),
    onAttempt: (attempt) => {
      const store = useImageStore.getState();
      if (store.runToken !== token) return;
      useImageStore.setState({ modelAttempts: [...store.modelAttempts.filter((item) => item.position !== attempt.position), attempt] });
    },
    skipReason: ({ model: configured, provider }) => {
      const model = withImageFamily(configured);
      const route = effectiveImageRoute(provider.apiStandard, model.caps);
      if (edit && model.caps?.edit === false) return i18n.t("ai.modelPicker.modelGroupImageEditUnsupported");
      if ((ctx.negative && route !== "comfyui") || (ctx.negativeInPrompt && route === "comfyui")) {
        return i18n.t("ai.modelPicker.modelGroupImageOptionsUnsupported");
      }
      if (validateImageSelection(model.caps, { ...ctx, sizingMode: ctx.sizingMode ?? "ratio" }) ||
          ((ctx.n ?? 1) > 1 && (route === "chat" || route === "responses" || route === "midjourney" || model.caps?.options?.seedreamMode === "layers"))) {
        return i18n.t("ai.modelPicker.modelGroupImageOptionsUnsupported");
      }
      return undefined;
    },
  });
}

function callModel(ctx: RunContext, token: number, prompt: string, images: string[], onDelivered?: () => void): Promise<ImageResult> {
  return generateImage(
    imageConnOf(ctx.model, ctx.provider, ctx.apiKey),
    {
      prompt,
      ...(ctx.negative ? { negative: ctx.negative } : {}),
      ...(images.length ? { images } : {}),
      n: ctx.n ?? 1,
      ...imageRequestParams(
        ctx.model.caps,
        { aspect: ctx.aspect, resolution: ctx.resolution, quality: ctx.quality, size: ctx.size, sizingMode: ctx.sizingMode },
        // The first input is the picture being edited; its size lets a
        // dialect keep the framing at the requested tier (qwen-image).
        { edit: images.length > 0, ...(images[0] ? { inputSize: inputImageSize(images[0]) } : {}) },
      ),
      signal: ctx.signal,
      onPreview: (image) => {
        if (useImageStore.getState().runToken !== token) return;
        onDelivered?.();
        useImageStore.setState({ preview: image.dataUrl });
      },
      onSettled: (result) => settleImageResult(ctx.projectPath, ctx.model, images.length ? "image-edit" : "image-gen", images.length, result),
    },
  );
}

/**
 * Record what a run cost when its result arrives too late to keep.
 *
 * The provider has already charged for it, so dropping the result must not
 * also drop the accounting — the spend report would otherwise understate what
 * the author actually paid.
 */
function bill(ctx: RunContext, task: "image-gen" | "image-edit", result: ImageResult): void {
  void recordImageUsage(ctx.projectPath, ctx.model, task, result.images.length, result.usage, specOf(ctx), inputsOf(task), result.requestId, result.evidence);
}

/**
 * 这次请求的规格，交给计费组去档位表里匹配（lib/ai/feeGroup.matchRate）。
 *
 * 作者打进去的像素尺寸优先，其次是方言的分辨率档——两种都可能，归一化在
 * 匹配那一侧（`1024*1024` 与 `1k` 都认）。上游没有回显规格的通道，所以这里
 * 用的是**请求的**值。
 */
function specOf(ctx: RunContext): { size?: string; quality?: string } {
  return imageSelectedSpec(ctx.model.caps, { ...ctx, sizingMode: ctx.sizingMode ?? (ctx.size && !ctx.model.caps?.dialect ? "exact" : undefined) });
}

/**
 * 编辑一次至少交一张参考图；生成不交。张数在这里只能是 1——这条路径每次
 * 只送一张底图（`images[0]`）。
 */
function inputsOf(task: "image-gen" | "image-edit"): number {
  return task === "image-edit" ? 1 : 0;
}

/** Write a result's candidates to scratch and bill the run. */
async function materialize(
  ctx: RunContext,
  sessionId: string,
  turn: Pick<ImageTurn, "parentId" | "instruction" | "degraded">,
  result: ImageResult,
): Promise<ImageTurn> {
  const id = nanoid(6);
  await recordImageUsage(
    ctx.projectPath,
    ctx.model,
    turn.parentId ? "image-edit" : "image-gen",
    result.images.length,
    result.usage,
    specOf(ctx),
    inputsOf(turn.parentId ? "image-edit" : "image-gen"),
    result.requestId,
    result.evidence,
  );
  const candidates = await writeCandidates(ctx.projectPath, sessionId, id, result.images);
  const spec = result.evidence?.spec ?? specOf(ctx);
  const groupResponse = ctx.modelGroup ? {
    modelId: ctx.model.modelId,
    modelName: ctx.model.name,
    size: spec.size,
    aspect: ctx.aspect,
    estimatedCost: result.evidence?.reportedCost ?? imageCostFor(ctx.model, 1, undefined, spec),
  } : undefined;
  return { id, ...turn, candidates, chosen: 0, text: result.text, groupResponse };
}
