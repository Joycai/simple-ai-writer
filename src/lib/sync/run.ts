import { canonical, validateSchemaForProfile, applyLoreSchema, readSchemaProfile } from "../profile/transferSchema";
import { SCHEMA_PATH, schemaMerge, schemaHash } from "./schema";
/**
 * Executing a plan.
 *
 * The plan (`./plan`) decides *what*; this decides *how*, under three rules the
 * rest of the feature depends on:
 *
 * **1. Nothing local is ever unlinked.** An entry a pull replaces or removes is
 * *moved* into `.ai-writer/backups/`, the same flat directory
 * `applyLoreImport`'s `displaceEntity` and the agent's `delete_lore_entity`
 * already use. A knowledge base is tens of hours of the author's work and the
 * app has no undo for it; one place to look is the whole recovery story.
 *
 * **2. A pull snapshots the entire tree first, outside the project.** Per-entry
 * backups cover a per-entry mistake; they do not cover "I pulled the wrong
 * direction". The whole-tree zip does, and it costs a second (docs §14.3). It
 * lands in the app's data directory rather than in `.ai-writer/backups/`
 * because the project folder is the thing being overwritten: a safety net
 * stored inside it shares the fate of a folder restored, moved or synced by
 * some other tool.
 *
 * **3. Every write carries a precondition, even when the author accepted the
 * warnings.** Those are different guarantees: the author accepted what the plan
 * *showed them*, while `If-Match` catches what changed on the server between
 * the plan being drawn and this write landing. Dropping the header because the
 * author clicked through a warning would remove the second one silently.
 * A pull checks the local target under the lock shared by entry gallery writes.
 *
 * A step that fails does not abort the run: the remaining entries are still
 * worth syncing, and the snapshot advances only for the ones that landed, so a
 * retry re-plans the rest correctly instead of treating them all as conflicts.
 * A step the author *skipped* is the same case seen from the other end — it
 * never reaches here at all (`actionableSteps`), so the two sides stay
 * genuinely out of sync and the next plan says so again.
 */

import {
  fileExists,
  makeDir,
  readBinaryFile,
  removeDir,
  removeFile,
  renamePath,
  writeBinaryFile,
  writeFile,
} from "../fs/fileio";
import { withGalleryWrite } from "../lore/gallery";
import type { SyncBinding, SyncPlan, SyncStep } from "./model";
import { actionableSteps } from "./plan";
import type { Expect, SyncClient } from "./client";
import { SyncConflictError } from "./client";
import { entryDir, hashEntryDir, loreRoot, unzipEntry, zipEntry } from "./local";
import { advanceSnapshot, syncStagingPath } from "./store";
import { baseName, dirName, toPosixPath } from "../paths";
import { newBackupPath } from "./backups";

interface StepFailure {
  path: string;
  /** True when a target moved since the plan was drawn. */
  conflict: boolean;
  message: string;
}

export interface SyncRunResult {
  /** Paths that reached the intended state on both sides. */
  succeeded: string[];
  failures: StepFailure[];
  /** Where the pre-pull whole-tree backup went; null for a push. */
  backupPath: string | null;
  /** The binding to persist: snapshot advanced for what actually landed. */
  binding: SyncBinding;
}

/**
 * `.ai-writer/backups/` is where anything displaced goes. Flat and timestamped,
 * matching what the rest of the app writes there so one listing shows
 * everything recoverable regardless of which feature displaced it.
 */
function backupsDir(projectPath: string): string {
  return `${toPosixPath(projectPath)}/.ai-writer/backups`;
}

/** A filesystem-safe stem for an entry path (`characters/爱丽丝`). */
function flatten(path: string): string {
  return path.replace(/[/\\]/g, "-");
}

interface RunOptions {
  projectPath: string;
  binding: SyncBinding;
  client: SyncClient;
  plan: SyncPlan;
  /** Progress callback, called before each step is attempted. */
  onProgress?: (done: number, total: number, path: string) => void;
}

export async function runSync(options: RunOptions): Promise<SyncRunResult> {
  const { projectPath, binding, plan, onProgress } = options;
  const steps = actionableSteps(plan);
  const currentSchema = plan.schema ? await validateSchemaPreview(options) : null;

  const staging = syncStagingPath(projectPath);
  // A previous run that was killed mid-flight leaves its scratch behind; the
  // directory is disposable by definition, so clearing it is the cheapest way
  // to keep names from colliding with a half-finished unpack.
  await removeDir(staging).catch(() => {});
  await makeDir(staging);

  const backsUpSchema = currentSchema && steps.some((step) => step.path === SCHEMA_PATH);
  const profile = backsUpSchema
    ? currentSchema.raw ?? JSON.stringify({ version: 3, enabled: ["novel"] })
    : null;
  const backupPath = plan.direction === "pull" ? await backupLoreTree(projectPath, staging, profile) : null;

  const succeeded: string[] = [];
  const failures: StepFailure[] = [];
  const reached: Record<string, string> = {};
  // Entries whose snapshot value this run is entitled to move. Steps that ran
  // are added as they land; the ones seeded here are those the plan found
  // *already identical* on both sides — they are in sync whether or not
  // anything executed, and leaving them out is how a snapshot ends up missing
  // the very entries a later edit will be judged against. (Absent from the
  // snapshot, an edit on one side reads as "both sides moved", so a push of
  // your own work would be reported as a two-sided conflict.)
  const settled: string[] = [];
  for (const step of plan.steps) {
    if (step.path === SCHEMA_PATH || step.action !== "none") continue;
    settled.push(step.path);
    // Both sides agree there is nothing here: `advanceSnapshot` drops it.
    if (step.sourceHash) reached[step.path] = step.sourceHash;
  }

  for (const [index, step] of steps.entries()) {
    onProgress?.(index, steps.length, step.path);
    try {
      if (step.path === SCHEMA_PATH) {
        await runSchema(options);
        succeeded.push(step.path);
        continue;
      }
      if (plan.direction === "push") await pushStep(options, step, staging);
      else await pullStep(options, step, staging);
      succeeded.push(step.path);
      settled.push(step.path);
      // The state both sides now hold. A delete leaves nothing, and
      // `advanceSnapshot` reads the missing key as "drop it".
      if (step.sourceHash) reached[step.path] = step.sourceHash;
    } catch (err) {
      if (step.path === SCHEMA_PATH) throw err; // Definitions must land before dependent entries.
      failures.push({
        path: step.path,
        conflict: err instanceof SyncConflictError,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  onProgress?.(steps.length, steps.length, "");

  await removeDir(staging).catch(() => {});
  if (plan.schema) {
    const merged = schemaMerge(plan).schema;
    const applied = succeeded.includes(SCHEMA_PATH);
    const local = applied && plan.direction === 'pull' ? merged : plan.schema.local;
    const remote = applied && plan.direction === 'push' ? merged : plan.schema.remote;
    const localHash = await schemaHash(local);
    if (localHash === await schemaHash(remote)) {
      reached[SCHEMA_PATH] = localHash;
      settled.push(SCHEMA_PATH);
    }
  }

  return {
    succeeded,
    failures,
    backupPath,
    binding: {
      ...binding,
      snapshot: advanceSnapshot(binding.snapshot, reached, settled),
      // Stamped only when everything landed. A partial run leaves the previous
      // timestamp, so "last synced" never claims a completeness it lacks.
      lastSyncAt: failures.length === 0 ? new Date().toISOString() : binding.lastSyncAt,
    },
  };
}

/**
 * Zip the whole lore tree into the app's data directory before a pull.
 *
 * Throws rather than degrading: a pull whose safety net is missing is exactly
 * the run that should not start.
 *
 * The project and minute make a listing readable. A unique suffix prevents a
 * concurrent cleanup from targeting a new archive at a previously listed path.
 */
async function backupLoreTree(projectPath: string, staging: string, profile: string | null): Promise<string> {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const project = baseName(projectPath) || "project";
  const dest = await newBackupPath(stamp, project);

  // Written via the staging directory first so a failure part-way leaves no
  // truncated archive sitting among the backups looking like a usable one.
  const tmp = `${staging}/lore-backup.zip`;
  await zipEntry(loreRoot(projectPath), tmp);
  const sidecar = `${dest}.profile.json`;
  try {
    if (profile !== null) await writeFile(sidecar, profile);
    await renamePath(tmp, dest);
  } catch (error) {
    if (profile !== null) await removeFile(sidecar).catch(() => {});
    throw error;
  }
  return dest;
}

/** The precondition a step implies — see rule 3 in the module docs. */
function expectationFor(step: SyncStep): Expect {
  return step.targetHash === null ? { kind: "absent" } : { kind: "hash", hash: step.targetHash };
}

async function pushStep(options: RunOptions, step: SyncStep, staging: string): Promise<void> {
  const { projectPath, binding, client } = options;
  const expect = expectationFor(step);

  if (step.action === "delete") {
    await client.deleteEntry(binding.kbId, step.path, expect);
    return;
  }

  const zipPath = `${staging}/push-${flatten(step.path)}.zip`;
  const files = await zipEntry(entryDir(projectPath, step.path), zipPath);
  if (files === 0) {
    // An entry directory holding nothing the archive would carry. Uploading it
    // would replace a real remote entry with an empty one under a hash that
    // describes emptiness — a silent deletion wearing an overwrite's clothes.
    throw new Error(`"${step.path}" has no files to upload — it looks empty on disk`);
  }
  const bytes = await readBinaryFile(zipPath);
  // `step.sourceHash` is what the plan was drawn against; sending it (rather
  // than re-hashing here) keeps the value the author approved and the value the
  // server records identical.
  await client.uploadEntry(binding.kbId, step.path, step.sourceHash!, bytes, expect);
  await removeFile(zipPath).catch(() => {});
}

async function pullStep(options: RunOptions, step: SyncStep, staging: string): Promise<void> {
  const { projectPath, binding, client } = options;
  const target = entryDir(projectPath, step.path);

  if (step.action === "delete") {
    await withGalleryWrite(target, async () => {
      await checkPullTarget(target, step);
      await displace(projectPath, step.path, target);
    });
    return;
  }

  const stem = flatten(step.path);
  const zipPath = `${staging}/pull-${stem}.zip`;
  const unpacked = `${staging}/unpack-${stem}`;

  const { bytes, hash } = await client.downloadEntry(binding.kbId, step.path);
  await writeBinaryFile(zipPath, bytes);
  await removeDir(unpacked).catch(() => {});
  await unzipEntry(zipPath, unpacked);

  // Verify before anything is displaced. The server's header, the plan's
  // expectation and what actually unpacked all have to agree — a mismatch means
  // the archive is not what either side thought, and the one thing that must
  // not happen is the author's copy being moved aside to make room for it.
  const landed = await hashEntryDir(unpacked);
  const expected = step.sourceHash;
  if (landed !== expected || (hash && hash !== expected)) {
    throw new Error(
      `"${step.path}" did not arrive intact (expected ${short(expected)}, ` +
        `server said ${short(hash)}, unpacked as ${short(landed)}) — nothing was changed`,
    );
  }

  await withGalleryWrite(target, async () => {
    const exists = await checkPullTarget(target, step);
    await makeDir(dirName(target));
    const displaced = exists ? await displace(projectPath, step.path, target) : null;
    try {
      await renamePath(unpacked, target);
    } catch (err) {
      // A failed install must put the previous entry back before releasing the lock.
      if (displaced) {
        try {
          await renamePath(displaced, target);
        } catch (restoreErr) {
          throw new Error(
            `Could not write "${step.path}", and the entry it was replacing could not be restored ` +
              `either. It is at ${displaced} — move it back to ${target} by hand. ` +
              `(${String(err)}; ${String(restoreErr)})`,
          );
        }
      }
      throw err;
    }
  });
  await removeFile(zipPath).catch(() => {});
}

async function checkPullTarget(target: string, step: SyncStep): Promise<boolean> {
  const actual = await fileExists(target) ? await hashEntryDir(target) : null;
  if (actual !== step.targetHash) {
    throw new SyncConflictError(step.path, actual, `Local entry "${step.path}" changed after the sync preview.`);
  }
  return actual !== null;
}

/** Move an entry directory into `backups/` and return where it went. */
async function displace(projectPath: string, path: string, dir: string): Promise<string> {
  await makeDir(backupsDir(projectPath));
  const dest = `${backupsDir(projectPath)}/replaced-${Date.now()}-${flatten(path)}`;
  await renamePath(dir, dest);
  return dest;
}

function short(hash: string | null | undefined): string {
  return hash ? `${hash.slice(0, 8)}…` : "nothing";
}

async function runSchema({ projectPath, binding, client, plan }: RunOptions): Promise<void> {
  const schema = plan.schema;
  if (!schema) throw new Error('Missing schema preview');
  await validateSchemaPreview({ projectPath, binding, client, plan });
  const merged = schemaMerge(plan).schema;
  if (plan.direction === 'push') {
    if (!client.putSchema) throw new Error('Server does not support category definitions');
    await client.putSchema(binding.kbId, merged, schema.remoteHash ? { kind: 'hash', hash: schema.remoteHash } : { kind: 'absent' });
  } else {
    await applyLoreSchema(projectPath, schema.local, merged);
  }
}

async function validateSchemaPreview({ projectPath, binding, client, plan }: RunOptions) {
  const schema = plan.schema!;
  const current = await readSchemaProfile(projectPath);
  if (canonical(current.schema) !== canonical(schema.local)) throw new Error('Category definitions changed; reopen the preview');
  if (plan.direction === "pull") validateSchemaForProfile(schemaMerge(plan).schema, current.selection);
  const remote = await client.manifest(binding.kbId);
  if (remote.schema === undefined || (remote.schema?.hash ?? null) !== schema.remoteHash) {
    throw new SyncConflictError(SCHEMA_PATH, remote.schema?.hash ?? null, 'Remote category definitions changed; reopen the preview');
  }
  return current;
}
