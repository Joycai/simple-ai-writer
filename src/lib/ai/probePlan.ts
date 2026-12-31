import type { ConnOptions } from "./conn";
import {
  type ProbeFinding, type Calibration, type TruncationResult, type ProbeSuggestion, type ProbeCost,
  estimateProbeCost,
} from "./probeAnalysis";

/** Padding sizes for the two-point tokenizer calibration. */
export const CAL_SMALL_CHARS = 600;
export const CAL_LARGE_CHARS = 6_000;

/**
 * Prompt size for the quick truncation check.
 *
 * Bounded rather than "90% of the declared window" so a quick probe on a 1M
 * model still costs cents. 8k comfortably clears the case this whole feature
 * exists for — ollama's default `num_ctx` of 2048/4096 — and anything tighter
 * than 8k is caught too. Caps *above* 8k need the deep pass, and the UI says so.
 */
export const QUICK_TRUNCATION_TOKENS = 8_192;

/** Share of the declared window the deep truncation check fills. */
export const DEEP_TRUNCATION_RATIO = 0.9;

/** Output length the generation test asks for when nothing else is known. */
const DEFAULT_OUTPUT_TEST_TOKENS = 4_096;
/** …and the ceiling on it, so an opt-in test can't bill for a 64k generation. */
const MAX_OUTPUT_TEST_TOKENS = 16_384;

/** Fallback chars-per-token before calibration has run. */
export const ASSUMED_CHARS_PER_TOKEN = 4;

/** Attempts per request when the failure looks transient (429 / 5xx). */
export const RETRY_ATTEMPTS = 3;
export const RETRY_BASE_DELAY_MS = 1_200;

/**
 * Per-request timeout. Independent of the chat timeout on purpose: a local
 * backend handed a large context may page for minutes, and the probe must not
 * inherit a chat-sized patience.
 */
export const REQUEST_TIMEOUT_MS = 180_000;

export type ProbeStage =
  | "discover"
  | "error-probe"
  | "calibrate"
  | "truncation"
  | "binary-search"
  | "output-test";

export type ProbeTarget = Pick<ConnOptions, "baseUrl" | "apiKey" | "standard" | "authMode" | "modelId" | "vertexAccountId" | "platform">;

export interface ProbeOptions extends ProbeTarget {
  /** The context window currently configured, used to size the deep checks. */
  claimedContext?: number;
  /** The max-output currently configured, used to size the generation test. */
  claimedMaxOutput?: number;
  /** Run the binary search and the full-window truncation check. Costs money. */
  deep?: boolean;
  /** Generate for real to measure output length. Costs output tokens. */
  measureOutput?: boolean;
  signal?: AbortSignal;
  onProgress?: (stage: ProbeStage, detail?: string) => void;
}

export type ProbeWarningCode =
  | "models-endpoint-failed"
  | "no-usage-reported"
  | "rate-limited"
  | "server-error"
  | "payload-too-large"
  | "auth-failed"
  | "param-switched"
  | "truncation-unproven"
  | "aborted";

export interface ProbeWarning {
  code: ProbeWarningCode;
  detail?: string;
}

export interface OutputTestResult {
  requested: number;
  produced: number;
  finishReason?: string;
  /** True when the server stopped us at a lower ceiling than we asked for. */
  capped: boolean;
}

export interface ProbeReport {
  findings: ProbeFinding[];
  calibration?: Calibration;
  truncation?: TruncationResult;
  outputTest?: OutputTestResult;
  /** Largest prompt accepted without a 4xx, when the deep search ran. */
  acceptedLimit?: number;
  suggestion: ProbeSuggestion;
  warnings: ProbeWarning[];
  /** What the run actually spent, for the receipt shown after it finishes. */
  spent: ProbeCost;
  probedAt: number;
  /**
   * Whether the endpoint answered at least one completion request — that the
   * run looked at the endpoint at all, whatever its numbers came to.
   */
  answered: boolean;
}

// ─── Cost planning ───────────────────────────────────────────────────────────

interface ProbePlanInput {
  claimedContext?: number;
  claimedMaxOutput?: number;
  deep?: boolean;
  measureOutput?: boolean;
  priceIn: number;
  priceOut: number;
}

/**
 * Up-front estimate for a probe plan. Shown before the button is pressed —
 * consenting to a cost you can't see isn't consent.
 */
export function planProbeCost(input: ProbePlanInput): ProbeCost {
  const claimed = input.claimedContext ?? 0;
  // Calibration: two short prompts.
  let inputTokens = Math.ceil((CAL_SMALL_CHARS + CAL_LARGE_CHARS) / ASSUMED_CHARS_PER_TOKEN);
  let outputTokens = 4;

  const quickTruncation = claimed > 0
    ? Math.min(QUICK_TRUNCATION_TOKENS, Math.floor(claimed * DEEP_TRUNCATION_RATIO))
    : QUICK_TRUNCATION_TOKENS;
  inputTokens += input.deep && claimed > 0
    ? Math.floor(claimed * DEEP_TRUNCATION_RATIO)
    : quickTruncation;

  if (input.deep) {
    // Binary search converges geometrically, so the sum of the probes is on the
    // order of twice the final answer.
    inputTokens += claimed > 0 ? claimed * 2 : QUICK_TRUNCATION_TOKENS * 2;
  }
  if (input.measureOutput) {
    outputTokens += outputTestTokens(input.claimedMaxOutput);
  }
  return estimateProbeCost(inputTokens, outputTokens, input.priceIn, input.priceOut);
}

export function outputTestTokens(claimedMaxOutput?: number): number {
  const want = claimedMaxOutput && claimedMaxOutput > 0
    ? claimedMaxOutput
    : DEFAULT_OUTPUT_TEST_TOKENS;
  return Math.min(MAX_OUTPUT_TEST_TOKENS, want);
}
