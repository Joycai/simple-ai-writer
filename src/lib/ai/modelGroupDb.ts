import type Database from "@tauri-apps/plugin-sql";
import type { SqlStatement } from "../sqlTx";
import { parseModelGroup, type ModelGroup } from "./modelGroups";

type Db = Awaited<ReturnType<typeof Database.load>>;

export async function ensureModelGroupSchema(db: Db): Promise<void> {
  // A single row owns the order. Deliberately no member foreign keys: a
  // deleted model remains visible in the editor until the author replaces it.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS model_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      member_ids TEXT NOT NULL CHECK (json_valid(member_ids) AND json_type(member_ids) = 'array')
    )
  `);
}

export async function listModelGroups(db: Db): Promise<ModelGroup[]> {
  const rows = await db.select<{ id: string; name: string; member_ids: string }[]>(
    "SELECT id, name, member_ids FROM model_groups ORDER BY rowid",
  );
  return rows.flatMap((row) => {
    const group = parseModelGroup({ id: row.id, name: row.name, memberIds: JSON.parse(row.member_ids) });
    return group ? [group] : [];
  });
}

export function modelGroupUpsert(group: ModelGroup): SqlStatement {
  return {
    sql: `INSERT INTO model_groups (id, name, member_ids) VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, member_ids = excluded.member_ids`,
    values: [group.id, group.name, JSON.stringify(group.memberIds)],
  };
}

/**
 * Remap all saved groups within the channel-merge transaction. The SQL reads
 * current rows so a different window's recently saved group is included.
 */
export function modelGroupRemapStatements(remap: Readonly<Record<string, string>>): SqlStatement[] {
  if (Object.keys(remap).length === 0) return [];
  return [{
    sql: `WITH replacements AS (SELECT key, value FROM json_each(?))
          UPDATE model_groups
          SET member_ids = (
            SELECT json_group_array(id)
            FROM (
              SELECT COALESCE(replacement.value, member.value) AS id
              FROM json_each(model_groups.member_ids) AS member
              LEFT JOIN replacements AS replacement ON replacement.key = member.value
              GROUP BY COALESCE(replacement.value, member.value)
              ORDER BY MIN(CAST(member.key AS INTEGER))
            )
          )
          WHERE EXISTS (
            SELECT 1 FROM json_each(model_groups.member_ids) AS member
            JOIN replacements AS replacement ON replacement.key = member.value
          )`,
    values: [JSON.stringify(remap)],
  }];
}
