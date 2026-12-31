import { imageTaskKey, readImageTask, reserveImageTask, saveImageTask, forgetImageTask } from "./imageTasks";
import { fetch } from "../http";
import { ProviderTaskFailedError } from "./types";
import { trimBase } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type ImageResult,
  ImageHttpError,
  readJson,
  withDeadline,
  urlToDataUrl,
  IMAGE_TASK_TIMEOUT_MS,
  IMAGE_TASK_SLOW_POLL_MS,
  sleep,
} from "./imageWire";

/** Explicit midjourney-proxy dialect; not a claim that Midjourney offers this API. */
export async function midjourneyImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  if ((req.n ?? 1) !== 1) throw new Error("midjourney-proxy returns one image grid per task.");
  if (req.mask) throw new Error("midjourney-proxy does not accept edit masks.");
  const base = trimBase(conn.baseUrl).replace(/\/(?:v1|mj)$/, "");
  const body = { prompt: req.prompt + (req.aspect && !/--(?:ar|aspect)\s/.test(req.prompt) ? ` --ar ${req.aspect}` : ""), base64Array: req.images ?? [] };
  const key = await imageTaskKey(`${base}/mj`, conn.modelId, conn.apiKey, body);
  let saved = await readImageTask(key);
  const deadline = withDeadline(req.signal, IMAGE_TASK_TIMEOUT_MS);
  const headers = { "Content-Type": "application/json", "mj-api-secret": conn.apiKey };
  try {
    if (!saved) {
      if (!await reserveImageTask(key, { endpoint: conn.baseUrl, modelId: conn.modelId })) throw new Error("An identical image task is being submitted. Retry to resume it.");
      const res = await fetch(`${base}/mj/submit/imagine`, { method: "POST", headers, body: JSON.stringify(body), signal: deadline.signal });
      if (!res.ok) {
        if ([400, 401, 403, 404, 422, 429].includes(res.status)) await forgetImageTask(key);
        throw new ImageHttpError("Image API error", res.status, await res.text());
      }
      const submitted = await readJson(res, "Image API error") as { code?: number; result?: string };
      if (![1, 21, 22].includes(submitted.code ?? 0) || !submitted.result) throw new ImageHttpError("Image API error", 200, JSON.stringify(submitted));
      saved = { taskId: submitted.result, requestId: crypto.randomUUID(), submittedAt: Date.now() };
      await saveImageTask(key, saved);
    }
    if (!saved.taskId) throw new Error("The previous image submission has an unknown outcome. Check the proxy task history before submitting again.");
    if (req.evidence) Object.assign(req.evidence, { taskKey: key, requestId: saved.requestId, pendingTask: saved.taskId });
    for (let polls = 0; ; polls++) {
      const res = await fetch(`${base}/mj/task/${encodeURIComponent(saved.taskId)}/fetch`, { headers, signal: deadline.signal });
      if (!res.ok) throw new ImageHttpError("Image task error", res.status, await res.text(), "task");
      const task = await readJson(res, "Image task error") as { status?: string; imageUrl?: string; failReason?: string };
      if (task.status === "SUCCESS" && task.imageUrl) {
        if (req.evidence) { delete req.evidence.pendingTask; req.evidence.generatedImages = 1; }
        return { images: [await urlToDataUrl(task.imageUrl, deadline.signal)] };
      }
      if (task.status === "FAILURE") {
        if (req.evidence) delete req.evidence.pendingTask;
        await forgetImageTask(key);
        throw new ProviderTaskFailedError(task.failReason || "Image task failed");
      }
      req.onProgress?.({ phase: "running", polls, elapsedMs: Date.now() - saved.submittedAt, timeoutMs: IMAGE_TASK_TIMEOUT_MS });
      await sleep(IMAGE_TASK_SLOW_POLL_MS, deadline.signal);
    }
  } finally { deadline.done(); }
}
