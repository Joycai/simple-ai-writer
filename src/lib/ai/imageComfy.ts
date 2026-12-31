import { analyzeComfyWorkflow, injectComfyInputs, parseComfySize, parseComfyWorkflow } from "../comfy/workflow";
import { fetch } from "../http";
import type { ImageCallLogger } from "./apiLog";
import { ProviderTaskFailedError } from "./types";
import { trimBase } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
  readJson,
  withDeadline,
  readImageJson,
  decodeDataUrl,
  extForMime,
  tryLinkedImage,
  throwIfNoneArrived,
  sleep,
} from "./imageWire";

// ─── ComfyUI (local instance, imported workflow) ─────────────────────────────
//
// The one route with no model id: the whole "model" is an API-format workflow
// the author exported from ComfyUI and imported in Settings (ImageCaps.comfy).
// This adapter only injects the request's values into the graph's placeholder
// nodes (lib/comfy/workflow.ts) and drives submit → poll → fetch; it never
// constructs nodes itself. Design: docs/feature/comfyui-plan.md §2.

/** Wall-clock cap on one workflow run — local SD on a weak GPU takes minutes. */
const COMFY_TASK_TIMEOUT_MS = 600_000;
/** Constant cadence: a loopback GET is nearly free, so no backoff needed. */
const COMFY_POLL_MS = 1_000;

/**
 * A fresh random seed per submission. ComfyUI caches node outputs by input
 * hash, so resubmitting a byte-identical graph re-executes nothing and can
 * complete without producing a new image — "retry" only means anything if the
 * seed moves. An explicit `extraBody.seed` overrides for reproducible runs.
 */
function randomComfySeed(): number {
  return Math.floor(Math.random() * 0xffff_ffff);
}

interface ComfyHistoryEntry {
  status?: { status_str?: string; completed?: boolean; messages?: [string, Record<string, unknown>][] };
  outputs?: Record<string, { images?: { filename?: string; subfolder?: string; type?: string }[] }>;
}

/**
 * The files a finished run produced. SaveImage nodes emit `type: "output"`,
 * PreviewImage emits `"temp"` — when both exist only the outputs count, so an
 * author's debugging preview nodes don't leak into the result.
 */
function collectComfyFiles(entry: ComfyHistoryEntry): { filename: string; subfolder: string; type: string }[] {
  const all: { filename: string; subfolder: string; type: string }[] = [];
  for (const out of Object.values(entry.outputs ?? {})) {
    for (const img of out.images ?? []) {
      if (img.filename) all.push({ filename: img.filename, subfolder: img.subfolder ?? "", type: img.type ?? "output" });
    }
  }
  const saved = all.filter((f) => f.type === "output");
  return saved.length ? saved : all;
}

/** A failed run's detail, shaped so parseErrorBody surfaces the message. */
function comfyErrorDetail(status: NonNullable<ComfyHistoryEntry["status"]>): string {
  for (const [name, data] of status.messages ?? []) {
    if (name === "execution_error") {
      const nodeType = typeof data.node_type === "string" ? data.node_type : "node";
      const msg = typeof data.exception_message === "string" ? data.exception_message : "execution failed";
      return JSON.stringify({ message: `${nodeType}: ${msg}` });
    }
  }
  return JSON.stringify({ message: status.status_str ?? "the workflow run failed" });
}

/**
 * Best-effort cancel after the author's 停止 (or the deadline): drop the job
 * from the queue, and only if it is confirmed to be the one *running* send an
 * interrupt — a blind /interrupt would kill whatever the author's own ComfyUI
 * tab happens to be rendering.
 */
async function cancelComfyTask(base: string, promptId: string): Promise<void> {
  try {
    await fetch(`${base}/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delete: [promptId] }),
    });
    const res = await fetch(`${base}/queue`);
    if (!res.ok) return;
    const q = (await res.json()) as { queue_running?: unknown[][] };
    const running = q.queue_running?.some((item) => Array.isArray(item) && item[1] === promptId);
    if (running) await fetch(`${base}/interrupt`, { method: "POST" });
  } catch {
    // The job at worst renders into ComfyUI's own output folder unobserved.
  }
}

/**
 * Upload one input image to ComfyUI's input store, returning the name a
 * LoadImage node's `image` input takes.
 *
 * A fresh random filename per upload, `overwrite` on: reusing a name would be
 * exactly the input-hash collision the seed randomization exists to avoid —
 * a LoadImage whose filename *and* bytes both repeat resolves from cache.
 *
 * **`Content-Type` must not be set here** — same multipart rule as
 * `openaiEdit`: the webview generates the boundary-bearing header only for
 * headers the caller did not declare.
 */
async function uploadComfyImage(base: string, dataUrl: string, signal: AbortSignal): Promise<string> {
  const { bytes, mime } = decodeDataUrl(dataUrl);
  const form = new FormData();
  const name = `aiwriter-${Math.random().toString(36).slice(2, 10)}.${extForMime(mime)}`;
  form.append("image", new Blob([bytes], { type: mime }), name);
  form.append("overwrite", "true");
  const res = await fetch(`${base}/upload/image`, { method: "POST", body: form, signal });
  if (!res.ok) throw new ImageHttpError("ComfyUI upload error", res.status, await res.text());
  const json = (await readJson(res, "ComfyUI upload error")) as { name?: string; subfolder?: string };
  if (!json.name) throw new ImageHttpError("ComfyUI upload error", 200, JSON.stringify(json).slice(0, 400));
  return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
}

export async function comfyImage(conn: ImageConn, req: ImageRequest, log: ImageCallLogger): Promise<ImageResult> {
  const raw = conn.comfy?.workflow;
  if (!raw) {
    throw new Error("This model has no ComfyUI workflow imported — import an API-format export in Settings → 渠道与模型.");
  }
  const parsed = parseComfyWorkflow(raw);
  if ("error" in parsed) {
    throw new Error(`The stored ComfyUI workflow no longer parses (${parsed.error}) — re-import it in Settings.`);
  }

  // Input images ride the workflow's own LoadImage nodes — checked before any
  // upload so a mismatch costs nothing. A plain Error on purpose: it stays out
  // of isEditUnsupportedError (which only reads ImageHttpError), so the
  // no-slots case surfaces as configuration advice instead of triggering the
  // degrade-to-regeneration retry against the same graph.
  const inputImages = req.images ?? [];
  const slots = analyzeComfyWorkflow(parsed.graph).loadImageNodes.length;
  if (inputImages.length > slots) {
    throw new Error(
      slots === 0
        ? "This workflow has no LoadImage node, so it cannot take input images — img2img and references need a workflow with one."
        : `This workflow has ${slots} image input(s) (LoadImage) but ${inputImages.length} were supplied — drop some references or export a workflow with more slots.`,
    );
  }

  const base = trimBase(conn.baseUrl);
  const deadline = withDeadline(req.signal, COMFY_TASK_TIMEOUT_MS);
  let promptId: string | undefined;
  try {
    // Uploads share the run's deadline — a stalled 8MB transfer to a hung
    // instance should die with the run, not hold its own timer.
    const explicitSeed = req.extraBody?.seed;
    const size = parseComfySize(req.size);
    const imageNames: string[] = [];
    for (const dataUrl of inputImages) {
      imageNames.push(await uploadComfyImage(base, dataUrl, deadline.signal));
    }
    const graph = injectComfyInputs(parsed.graph, {
      prompt: req.prompt,
      negative: req.negative,
      seed: typeof explicitSeed === "number" ? explicitSeed : randomComfySeed(),
      ...(size ?? {}),
      batch: req.n,
      ...(imageNames.length ? { imageNames } : {}),
    });
    if (!graph) {
      throw new Error(
        "No positive-prompt node could be located in this workflow — in ComfyUI, title a text node \"positive\"（正面） and re-export the API format.",
      );
    }
    const res = await fetch(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph }),
      signal: deadline.signal,
    });
    // A 400 here carries node_errors — missing custom nodes, renamed
    // checkpoints — which is exactly what the author needs to see verbatim.
    if (!res.ok) throw new ImageHttpError("ComfyUI error", res.status, await res.text());
    const submitted = (await readImageJson(res, "ComfyUI error", conn, req)) as { prompt_id?: string };
    if (!submitted.prompt_id) {
      throw new ImageHttpError("ComfyUI error", 200, JSON.stringify(submitted).slice(0, 400));
    }
    promptId = submitted.prompt_id;
    // Same rule as the DashScope task id: the one fact a hung poll would
    // otherwise take with it.
    log.note({ taskId: promptId });

    let misses = 0;
    let polls = 0;
    const submittedAt = Date.now();
    for (;;) {
      await sleep(COMFY_POLL_MS, deadline.signal);
      polls++;

      let entry: ComfyHistoryEntry | undefined;
      try {
        const poll = await fetch(`${base}/history/${promptId}`, { signal: deadline.signal });
        if (!poll.ok) throw new ImageHttpError("ComfyUI task error", poll.status, await poll.text(), "task");
        const json = (await readImageJson(poll, "ComfyUI task error", conn, req)) as Record<string, ComfyHistoryEntry>;
        entry = json[promptId];
      } catch (e) {
        // A loopback blip is rare but a restarting ComfyUI is not — ride out a
        // few misses before calling it real, like the DashScope poll does.
        if (deadline.signal.aborted || ++misses >= 3) throw e;
        continue;
      }
      misses = 0;

      // History only records finished runs — absent means still queued/running,
      // and there is no way here to tell which, so `phase` is left out.
      if (!entry) {
        req.onProgress?.({
          polls,
          elapsedMs: Date.now() - submittedAt,
          timeoutMs: COMFY_TASK_TIMEOUT_MS,
        });
        continue;
      }
      if (entry.status?.status_str === "error") {
        throw new ProviderTaskFailedError(`ComfyUI task failed: ${comfyErrorDetail(entry.status)}`);
      }

      const files = collectComfyFiles(entry);
      if (!files.length) {
        throw new NoImageError(
          "the workflow completed without producing an image — does it end in a SaveImage node? (An unchanged graph also re-executes nothing; the app randomizes the seed to avoid this.)",
        );
      }
      const images: GeneratedImage[] = [];
      const failures: unknown[] = [];
      for (const f of files) {
        const query =
          `filename=${encodeURIComponent(f.filename)}` +
          `&subfolder=${encodeURIComponent(f.subfolder)}` +
          `&type=${encodeURIComponent(f.type)}`;
        const img = await tryLinkedImage(`${base}/view?${query}`, deadline.signal, failures);
        if (img) images.push(img);
      }
      throwIfNoneArrived(images, failures);
      // No usage and no text: ComfyUI meters nothing, and billing stays on
      // pricePerImage (normally 0 — it is the author's own GPU).
      return { images };
    }
  } catch (e) {
    if (promptId && deadline.signal.aborted) void cancelComfyTask(base, promptId);
    throw e;
  } finally {
    deadline.done();
  }
}
