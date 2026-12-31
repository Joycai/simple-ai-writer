import {
  concreteScopeCollections, createEntity, createEntityWithContent,
  type LoreEntity, type LoreIndex, type LoreScope,
} from "../lib/lore";
import { removeDir, renamePath } from "../lib/fs/fileio";
import { readImageBytes } from "../lib/fs/images";

interface CreationState {
  index: LoreIndex;
  scope: LoreScope;
  scanProject(project: string, current?: () => boolean): Promise<void>;
  markMutated(): void;
  selectEntity(entity: LoreEntity, current?: () => boolean): Promise<void>;
}

export interface EntryCreation {
  current: () => boolean;
  signal?: AbortSignal;
  review?: {
    aliases: string[];
    summary: string;
    content: string;
    avatar?: string;
  };
  committed?: () => void;
}

/** Publish a reviewed draft in one directory move. Neither an unreadable
 * avatar nor a failed write should leave a half-created entry on the wall. */
async function publishReview(
  project: string, category: string, id: string, name: string, collections: string[],
  review: NonNullable<EntryCreation["review"]>, current: () => boolean,
) {
  const avatar = review.avatar ? await readImageBytes(review.avatar) : undefined;
  if (!current()) return false;
  const staging = `${project}/.ai-writer/tmp/lore-${crypto.randomUUID()}`;
  try {
    const source = await createEntityWithContent(
      staging, category, id, name, review.aliases, review.summary, "\n" + review.content,
      { collections, avatarBytes: avatar && { data: avatar.bytes, ext: avatar.ext } },
    );
    if (!current()) return false;
    // Only this save owns the staging directory. No live entry has moved.
    await renamePath(source, `${project}/.ai-writer/lore/${category}/${id}`);
    return true;
  } finally {
    // Never delete the destination, even when publishing failed in a race.
    await removeDir(staging).catch(() => {});
  }
}

export async function createLoreEntry(
  get: () => CreationState, project: string, category: string, id: string, name: string,
  options?: EntryCreation,
) {
  const current = options?.current ?? (() => true);
  const pending = () => current() && !options?.signal?.aborted;
  if (!pending()) return;
  // User input must never turn a staged write or its destination into a path.
  if ([category, id].some((part) => !part || /[\\/]/.test(part) || part === "." || part === "..")) {
    throw new Error("Invalid entry address");
  }
  // Both manual and reviewed entries inherit only concrete collections.
  const collections = concreteScopeCollections(get().scope);
  if (options?.review) {
    if (!await publishReview(project, category, id, name, collections, options.review, pending)) return;
  } else {
    await createEntity(project, category, id, name, collections);
  }
  options?.committed?.();
  if (!current()) return;
  await get().scanProject(project, options?.current);
  if (!current()) return;
  get().markMutated();
  // A close racing the final move cannot retract the write. Refresh the
  // original project but do not navigate for a dismissed dialog.
  if (options?.signal?.aborted) return;
  const entity = get().index[category]?.find((e) => e.id === id);
  if (entity) await get().selectEntity(entity, pending);
}
