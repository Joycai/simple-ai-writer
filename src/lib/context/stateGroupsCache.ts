import { getDb } from "../project";
import { sqlTransaction } from "../sqlTx";
import { digest } from "./embeddingCache";
import { emptyJudgement, validSnapshot, type Judgement, type StateCandidate } from "./stateGroupsModel";

interface StateCheckpoint { length: number; readFrom: number; value: Judgement }
interface Row { rowid: number; position: number; version: string }

/** A prefix can recur after undo or rewind. Keep a bounded family of immutable versions. */
async function database(project: string) {
  const db = await getDb(project);
  await db.execute(`CREATE TABLE IF NOT EXISTS narrative_state_snapshots (
    timeline TEXT NOT NULL, roster TEXT NOT NULL, position INTEGER NOT NULL,
    version TEXT NOT NULL, payload TEXT NOT NULL,
    UNIQUE (timeline, roster, position, version))`);
  return db;
}

/** Discover previously active groups even when this turn names only "she".
 * Witnesses can outlive roster growth; the caller checks each against the new roster. */
export async function knownStateGroups(project: string, timeline: string, accepted: string) {
  const keys = new Set<string>();
  const witnesses: { value: unknown; end: number }[] = [];
  try {
    const db = await database(project);
    const rows = await db.select<(Row & { payload: string })[]>(
      `SELECT position, version, payload FROM narrative_state_snapshots
       WHERE timeline = ? AND position <= ? ORDER BY position DESC`, [timeline, accepted.length]);
    const hashes = new Map<number, string>();
    for (const row of rows) {
      const hash = hashes.get(row.position) ?? await digest(accepted.slice(0, row.position));
      hashes.set(row.position, hash);
      if (hash === row.version) {
        try {
          const value = JSON.parse(row.payload)?.value;
          const states = value?.states;
          if (Array.isArray(value?.witnessed)) {
            for (const item of value.witnessed) witnesses.push({ value: item, end: row.position });
          }
          if (states && typeof states === "object") for (const key of Object.keys(states)) keys.add(key);
        } catch { /* Ignore damaged rows when discovering candidates. */ }
      }
    }
  } catch { /* Discovery still works by names, explicit references and member keywords. */ }
  return { keys, witnesses };
}

export async function restoreState(project: string, timeline: string, roster: string, accepted: string,
  groups: StateCandidate[]): Promise<StateCheckpoint> {
  try {
    const db = await database(project);
    const rows = await db.select<Row[]>(
      `SELECT rowid, position, version FROM narrative_state_snapshots
       WHERE timeline = ? AND roster = ? AND position <= ? ORDER BY position DESC`,
      [timeline, roster, accepted.length]);
    const hashes = new Map<number, string>();
    for (const row of rows) {
      const prefix = accepted.slice(0, row.position);
      const version = hashes.get(row.position) ?? await digest(prefix);
      hashes.set(row.position, version);
      if (version !== row.version) continue;
      const [stored] = await db.select<{payload: string}[]>(
        "SELECT payload FROM narrative_state_snapshots WHERE rowid = ? AND version = ? AND timeline = ? AND roster = ?",
        [row.rowid, version, timeline, roster]);
      if (!stored) continue;
      try {
        const { readFrom, value } = JSON.parse(stored.payload);
        if (Number.isInteger(readFrom) && readFrom >= 0 && readFrom <= row.position && validSnapshot(value, groups, prefix, readFrom)) {
          return { length: row.position, readFrom, value };
        }
      } catch { /* Try an earlier verified prefix. */ }
    }
  } catch { /* A read-only or unavailable derived cache is optional. */ }
  return { length: 0, readFrom: 0, value: emptyJudgement() };
}

export async function saveState(project: string, timeline: string, roster: string, accepted: string,
  version: string, readFrom: number, value: Judgement) {
  try {
    await database(project);
    await sqlTransaction(`${project}/.ai-writer/project.db`, [{
      sql: `INSERT INTO narrative_state_snapshots (timeline, roster, position, version, payload)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (timeline, roster, position, version) DO UPDATE SET payload=excluded.payload
        WHERE json_extract(excluded.payload, '$.readFrom') < json_extract(narrative_state_snapshots.payload, '$.readFrom')`,
      values: [timeline, roster, accepted.length, version, JSON.stringify({ readFrom, value })],
    }, {
      sql: `DELETE FROM narrative_state_snapshots WHERE timeline = ? AND rowid NOT IN
        (SELECT rowid FROM narrative_state_snapshots WHERE timeline = ? ORDER BY rowid DESC LIMIT 16)`,
      values: [timeline, timeline],
    }, {
      sql: `DELETE FROM narrative_state_snapshots WHERE rowid IN
        (SELECT rowid FROM narrative_state_snapshots ORDER BY rowid DESC LIMIT -1 OFFSET 512)`,
      values: [],
    }]);
  } catch { /* State remains usable for the current request. */ }
}
