/**
 * Gemini per-request safety filtering settings.
 * Docs: https://ai.google.dev/gemini-api/docs/safety-settings#safety-filtering-per-request
 */

import type { ProtocolFamily } from "./types";

/** Harm categories that can be configured per request. */
export const GEMINI_HARM_CATEGORIES = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
] as const;

export type GeminiHarmCategory = (typeof GEMINI_HARM_CATEGORIES)[number];

/** Block thresholds, ordered from most permissive (index 0) to strictest. */
export const GEMINI_THRESHOLD_LEVELS = [
  "OFF",
  "BLOCK_NONE",
  "BLOCK_ONLY_HIGH",
  "BLOCK_MEDIUM_AND_ABOVE",
  "BLOCK_LOW_AND_ABOVE",
] as const;

type GeminiHarmThreshold = (typeof GEMINI_THRESHOLD_LEVELS)[number];

export type GeminiSafetySettings = Partial<Record<GeminiHarmCategory, GeminiHarmThreshold>>;

/** Default: don't block — this is a creative-writing tool that values freedom. */
export function defaultSafetySettings(): GeminiSafetySettings {
  return Object.fromEntries(
    GEMINI_HARM_CATEGORIES.map((c) => [c, "BLOCK_NONE"] as const),
  ) as GeminiSafetySettings;
}

/** Convert the stored record into the array shape the Gemini API expects. */
export function toSafetySettingsArray(
  s: GeminiSafetySettings | undefined,
): { category: GeminiHarmCategory; threshold: GeminiHarmThreshold }[] {
  if (!s) return [];
  return GEMINI_HARM_CATEGORIES.flatMap((category) =>
    s[category] ? [{ category, threshold: s[category]! }] : [],
  );
}

/** Whether a protocol family carries Gemini per-request safety settings. */
export function hasGeminiSafetySettings(family: ProtocolFamily): boolean {
  switch (family) {
    case "gemini":
    case "gemini_interactions":
      return true;
    default:
      return false;
  }
}

const INTERACTIONS_CATEGORY: Record<GeminiHarmCategory, string> = {
  HARM_CATEGORY_HARASSMENT: "harassment",
  HARM_CATEGORY_HATE_SPEECH: "hate_speech",
  HARM_CATEGORY_SEXUALLY_EXPLICIT: "sexually_explicit",
  HARM_CATEGORY_DANGEROUS_CONTENT: "dangerous_content",
};

const INTERACTIONS_THRESHOLD: Record<GeminiHarmThreshold, string> = {
  OFF: "off",
  BLOCK_NONE: "off",
  BLOCK_ONLY_HIGH: "block_only_high",
  BLOCK_MEDIUM_AND_ABOVE: "block_medium_and_above",
  BLOCK_LOW_AND_ABOVE: "block_low_and_above",
};

/** Convert the stored record into the snake_case array expected by Gemini Interactions API. */
export function toInteractionsSafetySettingsArray(
  s: GeminiSafetySettings | undefined,
): { type: string; threshold: string }[] {
  if (!s) return [];
  return GEMINI_HARM_CATEGORIES.flatMap((category) => {
    const threshold = s[category];
    return threshold ? [{ type: INTERACTIONS_CATEGORY[category], threshold: INTERACTIONS_THRESHOLD[threshold] }] : [];
  });
}
