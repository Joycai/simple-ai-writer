type Activity = { signal?: AbortSignal; pausesForApproval: boolean };

const activities = new Set<Activity>();
const listeners = new Set<() => void>();

export function subscribeAiActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function hasAiActivity(waiting: ReadonlySet<AbortSignal>): boolean {
  for (const activity of activities) {
    if (!activity.pausesForApproval || !activity.signal || !waiting.has(activity.signal)) return true;
  }
  return false;
}

export async function withAiActivity<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
  options?: { pausesForApproval: boolean },
): Promise<T> {
  if (signal?.aborted) return work();
  const activity = { signal, pausesForApproval: options?.pausesForApproval ?? false };
  const finish = () => {
    if (activities.delete(activity)) listeners.forEach((listener) => listener());
  };
  activities.add(activity);
  signal?.addEventListener("abort", finish, { once: true });
  try {
    listeners.forEach((listener) => listener());
    return await work();
  } finally {
    signal?.removeEventListener("abort", finish);
    finish();
  }
}
