import i18n from "../../i18n";
import { fetch } from "../http";
import { inferImageFamily } from "./imageRoute";
import { VERTEX_EXPRESS_BASE } from "./platforms";
import { vertexInteractionsModelId } from "./vertexServiceAccount";

export const VERTEX_EXPRESS_PROBE_MODEL = "gemini-4-hydrogen";

export function isNanoBanana3(modelId: string): boolean {
  return inferImageFamily(modelId) === "nanobanana-3";
}

export function vertexExpressModelUrl(
  modelId: string,
  action: ":generateContent" | ":streamGenerateContent?alt=sse" | ":countTokens",
): string {
  if (isNanoBanana3(modelId)) throw new Error(i18n.t("aiConfig.providers.vertex.expressLimits"));
  return `${VERTEX_EXPRESS_BASE}/models/${vertexInteractionsModelId(modelId)}${action}`;
}

export function vertexExpressHeaders(key: string): Record<string, string> {
  const trimmed = key.trim();
  if (!trimmed || /^AIza/.test(trimmed)) {
    throw new Error(i18n.t(trimmed ? "aiConfig.providers.vertex.aiStudioKey" : "aiConfig.providers.testMissingFields"));
  }
  return { "x-goog-api-key": trimmed };
}

export async function testVertexExpressConnection(apiKey: string): Promise<void> {
  const response = await fetch(vertexExpressModelUrl(VERTEX_EXPRESS_PROBE_MODEL, ":countTokens"), {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...vertexExpressHeaders(apiKey) },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hi" }] }] }),
  }, "probe");
  // A vendor error body may echo credential details. The status is enough here.
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(i18n.t("aiConfig.providers.vertex.expressTestFailed", { status: response.status }));
  }
  const result = await response.json().catch(() => null);
  if (typeof result?.totalTokens !== "number") {
    throw new Error(i18n.t("aiConfig.providers.vertex.expressUnexpectedReply"));
  }
}
