import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { imageTaskKey, readImageTask, reserveImageTask, saveImageTask, forgetImageTask } from "./imageTasks";
import { fetch } from "../http";
import type { ImageCallLogger } from "./apiLog";
import { ProviderTaskFailedError } from "./types";
import { retryableModelFailure } from "./modelGroupRun";
import {
  type ImageConn,
  type ImageRequest,
  type ImageResult,
  ImageHttpError,
  readJson,
  GENERATE_TIMEOUT_MS,
  withDeadline,
  readImageJson,
  collectLinkedImages,
  IMAGE_TASK_TIMEOUT_MS,
  IMAGE_TASK_SLOW_POLL_MS,
  sleep,
} from "./imageWire";

// ─── DashScope (Qwen / Wan image models, native protocol) ────────────────────
//
// DashScope's compatible-mode serves text models only; its image models speak
// the native `input.messages` / `parameters` shape at /api/v1. Generation and
// editing are the same call — input images are extra content parts — and the
// answer is a short-lived (24 h) https URL, downloaded immediately like every
// other link-returning endpoint here. Wan text-to-image is the one async case:
// submit with `X-DashScope-Async`, then poll /tasks/{id}.
// Protocol facts: docs/api/landscape.md.

/**
 * The native `/api/v1` base for a DashScope provider row.
 *
 * The provider preset stores the compatible-mode base
 * (`https://dashscope.aliyuncs.com/compatible-mode/v1`) because that is what
 * the text side speaks — deriving the native base from it means one provider
 * row and one keyring entry serve both, on the domestic and intl hosts alike.
 * A base that is already native (or a bare host) passes through unchanged.
 */
export function dashscopeNativeBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const host = trimmed.replace(/\/compatible-mode\/v1$/, "").replace(/\/api\/v1$/, "");
  return `${host}/api/v1`;
}

/** `1024x1024` → `1024*1024`; anything that isn't `W×H` (e.g. "2K") passes through. */
function normalizeDashscopeSize(size: string): string {
  const m = size.toLowerCase().match(/^(\d+)\s*[x*×]\s*(\d+)$/);
  return m ? `${m[1]}*${m[2]}` : size;
}

/**
 * The shared request body — sync and async take the same shape. `extraBody`
 * merges into `parameters` rather than the top level: that is DashScope's
 * knob namespace (`negative_prompt`, `watermark`, `seed`, `prompt_extend`…),
 * and the top level has only `model` and `input` beside it.
 */
function dashscopeBody(conn: ImageConn, req: ImageRequest): Record<string, unknown> {
  return {
    model: conn.modelId,
    input: {
      messages: [{
        role: "user",
        content: [
          ...(req.images ?? []).map((image) => ({ image })),
          { text: req.prompt },
        ],
      }],
    },
    parameters: {
      // Always explicit, unlike the other routes: wan2.7's documented default
      // is n = 4 — omitting the field there would draw (and bill) four
      // pictures when the author asked for one.
      n: req.n ?? 1,
      ...(req.size ? { size: normalizeDashscopeSize(req.size) } : {}),
      ...req.extraBody,
    },
  };
}

function dashscopeHeaders(conn: ImageConn): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
  };
}

/** Both output shapes: `choices[].message.content[]` (qwen) and `results[].url` (wan tasks). */
interface DashscopeOutput {
  choices?: { message?: { content?: ({ image?: string; text?: string } | string)[] } }[];
  results?: { url?: string }[];
  task_status?: string;
  code?: string;
  message?: string;
}

function parseDashscopeOutput(output: DashscopeOutput | undefined): { urls: string[]; texts: string[] } {
  const urls: string[] = [];
  const texts: string[] = [];
  for (const choice of output?.choices ?? []) {
    const content = choice.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "string") {
        if (part.trim()) texts.push(part);
      } else if (part.image) {
        urls.push(part.image);
      } else if (part.text) {
        texts.push(part.text);
      }
    }
  }
  for (const r of output?.results ?? []) if (r.url) urls.push(r.url);
  return { urls, texts };
}

/**
 * `POST /services/aigc/multimodal-generation/generation` — the synchronous
 * path, serving qwen-image-3.0*, qwen-image-edit*, z-image-turbo and wan
 * editing.
 */
export async function dashscopeImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const url = `${dashscopeNativeBase(conn.baseUrl)}/services/aigc/multimodal-generation/generation`;
  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: dashscopeHeaders(conn),
      body: JSON.stringify(dashscopeBody(conn, req)),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());
  const json = (await readImageJson(res, "Image API error", conn, req)) as { code?: string; output?: DashscopeOutput };
  // Status 200 with `code` set is how DashScope delivers e.g.
  // DataInspectionFailed — an ImageHttpError so the structured code survives.
  if (json.code) throw new ImageHttpError("Image API error", 200, JSON.stringify(json));

  const { urls, texts } = parseDashscopeOutput(json.output);
  return collectLinkedImages(urls, texts, req.signal);
}

/** Poll cadence: the documented ~3 s at first, easing off for long renders. */
const DASHSCOPE_POLL_MS = 3_000;
/**
 * The async task flow (wan text-to-image): submit to
 * `/services/aigc/image-generation/generation` with `X-DashScope-Async`, then
 * poll `/tasks/{id}` until it settles. One deadline spans the whole task —
 * the generation is minutes, not seconds, so the per-call cap would be wrong.
 */
export async function dashscopeAsyncImage(conn: ImageConn, req: ImageRequest, log: ImageCallLogger): Promise<ImageResult> {
  const base = dashscopeNativeBase(conn.baseUrl);
  const deadline = withDeadline(req.signal, IMAGE_TASK_TIMEOUT_MS);
  try {
    const body = dashscopeBody(conn, req);
    const key = await imageTaskKey(base, conn.modelId, conn.apiKey, body);
    let saved = await readImageTask(key);
    if (!saved) {
      if (!await reserveImageTask(key, { endpoint: conn.baseUrl, modelId: conn.modelId })) throw new Error("An identical image request is being submitted. Retry to resume it.");
      const res = await fetch(`${base}/services/aigc/image-generation/generation`, {
        method: "POST", headers: { ...dashscopeHeaders(conn), "X-DashScope-Async": "enable" },
        body: JSON.stringify(body), signal: deadline.signal,
      });
      if (!res.ok) {
        if ([400, 401, 403, 404, 422, 429].includes(res.status)) await forgetImageTask(key);
        throw new ImageHttpError("Image API error", res.status, await res.text());
      }
      const submitted = await readJson(res, "Image API error") as { code?: string; output?: { task_id?: string } };
      if (submitted.code || !submitted.output?.task_id) {
        const error = new ImageHttpError("Image API error", 200, JSON.stringify(submitted));
        if (submitted.code && retryableModelFailure(error)) await forgetImageTask(key);
        throw error;
      }
      saved = { taskId: submitted.output.task_id, requestId: crypto.randomUUID(), submittedAt: Date.now() };
      try { await saveImageTask(key, saved); }
      catch (e) { throw new Error(`Could not save image task ${saved.taskId}; do not submit again. ${String(e)}`); }
    }
    if (!saved.taskId) throw new Error("The previous image submission has an unknown outcome. Check the provider task history before submitting again.");
    const taskId = saved.taskId;
    if (req.evidence) Object.assign(req.evidence, { requestId: saved.requestId, taskKey: key, pendingTask: taskId });
    log.note({ taskId });

    let polls = 0;
    let misses = 0;
    const submittedAt = Date.now();
    for (;;) {
      await sleep(polls < 10 ? DASHSCOPE_POLL_MS : IMAGE_TASK_SLOW_POLL_MS, deadline.signal);
      polls++;

      let json: { output?: DashscopeOutput };
      try {
        const poll = await fetch(`${base}/tasks/${taskId}`, {
          headers: dashscopeHeaders(conn),
          signal: deadline.signal,
        });
        if (!poll.ok) throw new ImageHttpError("Image task error", poll.status, await poll.text(), "task");
        json = (await readImageJson(poll, "Image task error", conn, req)) as { output?: DashscopeOutput };
      } catch (e) {
        // The generation is already paid for and a poll is a cheap GET, so a
        // network blip or a 429 is worth riding out — but only a few in a row,
        // after which the error is real.
        if (deadline.signal.aborted || ++misses >= 3) throw e;
        continue;
      }
      misses = 0;

      const status = json.output?.task_status;
      if (status === "PENDING" || status === "RUNNING") {
        req.onProgress?.({
          phase: status === "PENDING" ? "queued" : "running",
          polls,
          elapsedMs: Date.now() - submittedAt,
          timeoutMs: IMAGE_TASK_TIMEOUT_MS,
        });
        continue;
      }
      if (status === "SUCCEEDED") {
        if (req.evidence) delete req.evidence.pendingTask;
        const { urls, texts } = parseDashscopeOutput(json.output);
        return await collectLinkedImages(urls, texts, deadline.signal);
      }
      const error = new ImageHttpError("Image task error", 200, JSON.stringify(json.output ?? json), "task");
      if (status !== "FAILED" && status !== "CANCELED") throw error;
      if (req.evidence) delete req.evidence.pendingTask;
      await forgetImageTask(key);
      if (status === "FAILED") throw new ProviderTaskFailedError(error.message);
      throw error;
    }
  } finally {
    deadline.done();
  }
}
