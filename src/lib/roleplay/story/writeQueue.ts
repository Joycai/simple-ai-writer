import { toPosixPath } from "../../paths";

const tails = new Map<string, Promise<void>>();

/**
 * Reserve the entire set before waiting, so A+B and B+A cannot deadlock or let
 * a later B-only operation jump ahead. Keep the caller's rejection separate
 * from the queue tail. Nested work may only acquire additional resources
 * (story/timeline + transcripts, then memory, then director plan).
 */
export function queueStoryFiles<T>(paths: readonly string[], run: () => Promise<T>): Promise<T> {
  const keys = [...new Set(paths.map(toPosixPath))];
  const result = Promise.all(keys.map((key) => tails.get(key))).then(run);
  const release = () => {
    for (const key of keys) {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
  const tail = result.then(release, release);
  for (const key of keys) tails.set(key, tail);
  return result;
}
