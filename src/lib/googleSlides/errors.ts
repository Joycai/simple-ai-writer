/**
 * Typed error model and HTTP response classifier for Google OAuth / Drive / Slides.
 */

export type GoogleSlidesErrorCode =
  | "beta_disabled"
  | "missing_client_config"
  | "not_authorized"
  | "auth_cancelled"
  | "auth_timeout"
  | "auth_expired"
  | "browser_open_failed"
  | "remote_not_found"
  | "permission_denied"
  | "export_size_limit"
  | "revision_conflict"
  | "local_file_changed"
  | "network_error"
  | "upload_uncertain"
  | "api_error";

interface GoogleSlidesErrorOptions {
  status?: number;
  editUrl?: string;
  presentationId?: string;
  cause?: unknown;
}

export class GoogleSlidesError extends Error {
  readonly code: GoogleSlidesErrorCode;
  readonly status?: number;
  readonly editUrl?: string;
  readonly presentationId?: string;

  constructor(code: GoogleSlidesErrorCode, message: string, opts?: GoogleSlidesErrorOptions) {
    super(message);
    this.name = "GoogleSlidesError";
    this.code = code;
    this.status = opts?.status;
    this.editUrl = opts?.editUrl;
    this.presentationId = opts?.presentationId;
    if (opts?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = opts.cause;
    }
  }
}

export function isGoogleSlidesError(err: unknown, code?: GoogleSlidesErrorCode): err is GoogleSlidesError {
  if (!(err instanceof GoogleSlidesError)) return false;
  return code === undefined || err.code === code;
}

interface GoogleErrorContext {
  editUrl?: string;
  presentationId?: string;
}

function extractGoogleErrorPayload(bodyText: string): {
  message: string;
  reasons: string[];
  grpcStatus: string;
} {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        message?: string;
        status?: string;
        errors?: { reason?: string; message?: string }[];
      } | string;
      error_description?: string;
    };
    if (typeof parsed.error === "string") {
      return {
        message: parsed.error_description ? `${parsed.error}: ${parsed.error_description}` : parsed.error,
        reasons: [parsed.error],
        grpcStatus: "",
      };
    }
    const err = parsed.error;
    const reasons = (err?.errors ?? [])
      .map((e) => e.reason ?? "")
      .filter(Boolean);
    return {
      message: err?.message || bodyText.slice(0, 300),
      reasons,
      grpcStatus: err?.status ?? "",
    };
  } catch {
    return {
      message: bodyText.slice(0, 300),
      reasons: [],
      grpcStatus: "",
    };
  }
}

/**
 * Map a non-2xx Google API response into a structured {@link GoogleSlidesError}.
 */
export function classifyGoogleApiError(
  status: number,
  bodyText: string,
  context?: GoogleErrorContext,
): GoogleSlidesError {
  const { message, reasons, grpcStatus } = extractGoogleErrorPayload(bodyText);
  const lower = `${message} ${reasons.join(" ")} ${grpcStatus}`.toLowerCase();

  if (status === 401 || lower.includes("invalid_grant")) {
    return new GoogleSlidesError("auth_expired", message || "Google authorization has expired.", {
      status,
      ...context,
    });
  }

  if (
    status === 403
    && (reasons.includes("exportSizeLimitExceeded")
      || lower.includes("exportsizelimitexceeded")
      || lower.includes("10 mb")
      || lower.includes("too large to be exported"))
  ) {
    return new GoogleSlidesError(
      "export_size_limit",
      message || "This presentation exceeds Google Drive's 10 MB API export limit.",
      { status, ...context },
    );
  }

  if (status === 403) {
    return new GoogleSlidesError(
      "permission_denied",
      message || "Permission denied for this Google Slides file.",
      { status, ...context },
    );
  }

  if (status === 404) {
    return new GoogleSlidesError(
      "remote_not_found",
      message || "The cloud Google Slides presentation could not be found.",
      { status, ...context },
    );
  }

  if (
    status === 412
    || (status === 400
      && (lower.includes("requiredrevisionid")
        || lower.includes("writecontrol")
        || lower.includes("failed_precondition")
        || lower.includes("revision")))
  ) {
    return new GoogleSlidesError(
      "revision_conflict",
      message || "The presentation was modified in Google Slides since it was last read.",
      { status, ...context },
    );
  }

  return new GoogleSlidesError(
    "api_error",
    message || `Google API request failed with HTTP ${status}.`,
    { status, ...context },
  );
}
