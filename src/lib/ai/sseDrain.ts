/** Drain any remaining HTTP framing bytes to EOF after a terminal SSE event so keep-alive connections and Tauri HTTP readers close cleanly. */
export const SSE_EOF_DRAIN_MS = 2_000;

/**
 * Drain an SSE reader until natural EOF (`done: true`) or until `timeoutMs` / `signal` aborts.
 *
 * Returns `true` when the stream reached EOF, or `false` if timed out, aborted, or errored. Never throws.
 */
export async function drainReaderToEof(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<boolean> {
  const signal = opts?.signal;
  if (signal?.aborted) return false;
  const timeoutMs = opts?.timeoutMs ?? SSE_EOF_DRAIN_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<"stop">((resolve) => {
    const finish = () => resolve("stop");
    timer = setTimeout(finish, timeoutMs);
    if (signal) {
      onAbort = finish;
      signal.addEventListener("abort", finish, { once: true });
    }
  });

  try {
    for (;;) {
      const outcome = await Promise.race([
        reader.read().then(
          (res) => (res.done ? ("eof" as const) : ("chunk" as const)),
          () => "error" as const,
        ),
        stop,
      ]);
      if (outcome === "eof") return true;
      if (outcome === "stop" || outcome === "error") return false;
    }
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
