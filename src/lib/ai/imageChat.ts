import { costReportHeaders, costReportingPlatform } from "./reportedCost";
import { fetch } from "../http";
import { usageSnapshot } from "./streamUsage";
import { ProviderRefusalError } from "./types";
import { openaiUrl } from "./urls";
import {
  type ImageConn,
  type ImageRequest,
  type GeneratedImage,
  type ImageResult,
  NoImageError,
  ImageHttpError,
  GENERATE_TIMEOUT_MS,
  withDeadline,
  readImageJson,
  imageFromBase64,
  imageFromDataUrl,
  classifyBareText,
  tryLinkedImage,
  throwIfNoneArrived,
} from "./imageWire";
import { isImageRefusalReason } from "./imageStream";

// ─── Chat completions (relay-hosted image models) ────────────────────────────

/**
 * `POST /chat/completions` — the route newAPI-style relays use for image models
 * that are not Imagen. The picture comes back inside the assistant message, and
 * every relay puts it somewhere slightly different, so all the known shapes are
 * accepted rather than betting on one:
 *
 *   - `message.images[]`      — OpenRouter's shape, adopted by newAPI
 *   - `message.content` parts — the multimodal-content array
 *   - markdown in the text    — `![img](data:…)` or `![img](https://…)`
 *
 * Anything that arrives as an http URL is downloaded, same as on the images
 * route: relays hand out expiring links.
 */
export async function chatImage(conn: ImageConn, req: ImageRequest): Promise<ImageResult> {
  const url = openaiUrl(conn.baseUrl, "/chat/completions");
  // The chat protocol has no size/aspect fields, so the only channel this
  // route has for the author's framing choice is the prompt itself. Saying it
  // there is imperfect; dropping it silently — which is what happened before —
  // meant asking for 9:16 and getting a square picture with no explanation.
  const framing = [
    req.aspect ? `aspect ratio ${req.aspect}` : "",
    req.size ? `output size ${req.size}` : "",
    req.imageSize ? `resolution ${req.imageSize}` : "",
  ].filter(Boolean).join(", ");
  const prompt = framing ? `${req.prompt}\n\n(Render at ${framing}.)` : req.prompt;

  const deadline = withDeadline(req.signal, GENERATE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...costReportHeaders(costReportingPlatform(conn)),
        ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: conn.modelId,
        messages: [{
          role: "user",
          // Always the parts array, even with no input image. An edit is just
          // a multimodal message here — the same `image_url` parts a vision
          // request uses, which is why relays accept it — and the relay that
          // translates this call into an image request answers a plain string
          // with `400 images[0] must be an http/https URL or image data URI`
          // while taking the one-part array (hk.chenmoai.com `[R]gpt-image-2`,
          // 2026-09; it had accepted the string an hour earlier, so the two
          // spellings reach different channels). The array is valid Chat
          // Completions everywhere; the string is the one that costs a route.
          content: [
            { type: "text", text: prompt },
            ...(req.images ?? []).map((url) => ({ type: "image_url", image_url: { url } })),
          ],
        }],
        stream: false,
        ...((conn.dialect === "nanobanana" || conn.dialect === "nanobanana-2" || conn.dialect === "nanobanana-3") ? {
          extra_body: { google: { image_config: {
            ...(req.aspect ? { aspect_ratio: req.aspect } : {}),
            ...(req.imageSize ? { image_size: req.imageSize } : {}),
          } } },
        } : {}),
        // Same "only when it isn't the default" rule as the other routes. Most
        // relays serving an image model here return one picture regardless;
        // the UI says so rather than letting the count silently mean nothing.
        ...(req.n && req.n > 1 ? { n: req.n } : {}),
        ...req.extraBody,
      }),
      signal: deadline.signal,
    });
  } finally {
    deadline.done();
  }

  if (!res.ok) throw new ImageHttpError("Image API error", res.status, await res.text());

  const json = (await readImageJson(res, "Image API error", conn, req)) as {
    choices?: { finish_reason?: string; message?: {
      content?: string | { type?: string; text?: string; image_url?: { url?: string } }[];
      refusal?: string;
      images?: ({ image_url?: { url?: string }; url?: string; b64_json?: string } | string)[];
      image_b64_json?: string;
    } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    error?: { message?: string } | string;
  };
  if (json.error) throw new ImageHttpError("Image API error", 200, JSON.stringify({ error: json.error }));

  // There is no one shape here — the protocol has no image field, so every
  // relay invents its own, and one answer often carries the same picture in
  // several places at once. Seen so far (each is a real endpoint, not a guess):
  //   - `images[].image_url.url` (OpenRouter-style, data URL or link)
  //   - `content` with markdown `![](…)` (newAPI serving Gemini image models)
  //   - `content` as a multimodal part array
  //   - `images[].b64_json` + `image_b64_json` + `content` = the same bare
  //     base64 string three times, and an *edit* answered with a bare signed
  //     URL as `content` (hk.chenmoai.com, `[R]gpt-image-2`, 2026-09)
  // Everything found is deduplicated by value, so a picture repeated across
  // fields comes out once; links are downloaded in the order they appeared.
  const message = json.choices?.[0]?.message;
  const found: (GeneratedImage | { link: string })[] = [];
  const seen = new Set<string>();
  const texts: string[] = [];
  const addBase64 = (b64: string, declared?: string) => {
    if (seen.has(b64)) return;
    seen.add(b64);
    found.push(imageFromBase64(b64, declared));
  };
  const addUrl = (u: string) => {
    if (u.startsWith("data:")) {
      const payload = u.slice(u.indexOf(",") + 1);
      if (seen.has(payload)) return;
      seen.add(payload);
      found.push(imageFromDataUrl(u));
    } else if (!seen.has(u)) {
      seen.add(u);
      found.push({ link: u });
    }
  };
  const addText = (text: string) => {
    const bare = classifyBareText(text);
    if (!bare) texts.push(text.trim());
    else if (bare.kind === "link") addUrl(bare.value);
    else addBase64(bare.value);
  };

  for (const entry of message?.images ?? []) {
    if (typeof entry === "string") addUrl(entry);
    else if (entry.b64_json) addBase64(entry.b64_json);
    else {
      const u = entry.image_url?.url ?? entry.url;
      if (u) addUrl(u);
    }
  }
  if (message?.image_b64_json) addBase64(message.image_b64_json);
  if (typeof message?.content === "string") {
    for (const m of message.content.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) addUrl(m[1]);
    // Strip the markdown images so the leftover prose reads as commentary —
    // unless the leftover *is* the picture (bare base64 or a bare link).
    const prose = message.content.replace(/!\[[^\]]*\]\([^)\s]+\)/g, "").trim();
    if (prose) addText(prose);
  } else if (Array.isArray(message?.content)) {
    for (const part of message.content) {
      if (part.image_url?.url) addUrl(part.image_url.url);
      else if (part.text) addText(part.text);
    }
  }

  const images: GeneratedImage[] = [];
  const failures: unknown[] = [];
  if (req.evidence && found.length) {
    req.evidence.generatedImages = Math.max(req.evidence.generatedImages ?? 0, found.length);
  }
  for (const f of found) {
    const img = "link" in f ? await tryLinkedImage(f.link, req.signal, failures) : f;
    if (img) images.push(img);
  }
  throwIfNoneArrived(images, failures);
  if (!images.length) {
    if (message?.refusal || isImageRefusalReason(json.choices?.[0]?.finish_reason)
        || (Array.isArray(message?.content) && message.content.some((part) => part.type === "refusal"))) {
      throw new ProviderRefusalError("The provider blocked or refused the image request.");
    }
    // The model replying in words is the usual symptom of a text model being
    // configured as an image one — say so with its own words attached.
    throw new NoImageError(texts.join(" ").slice(0, 200) || "the reply contained no image");
  }

  const usage = json.usage
    ? usageSnapshot("openai", json.usage)
    : undefined;
  return { images, usage, ...(texts.length ? { text: texts.join("\n\n") } : {}) };
}
