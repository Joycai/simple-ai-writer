import Database from "@tauri-apps/plugin-sql";
import { ensureFeeGroupSchema, migrateModelPricesToFeeGroups } from "./feeGroupDb";
import { ensureModelGroupSchema } from "./modelGroupDb";
import { ensureUsageSchema } from "./usageSchema";
import { ensureLearnedSchema } from "./learnedDb";
import { listProviders } from "./providerRows";
import { parseRouteFamily, activeFamily } from "./routes";
import { migrateLegacyThinking } from "./legacyThinking";

/**
 * `ALTER TABLE … ADD COLUMN`, skipped when the column is already there and
 * tolerant of losing the race to add it.
 *
 * "Read the columns, then add the missing ones" is not atomic, and this schema
 * check has historically run from more than one place. A second process (or a
 * second window) that added the column between the read and the write makes
 * SQLite answer `duplicate column name`, which is the outcome this function
 * was trying to produce anyway — so it is success, not failure.
 */
async function addColumn(
  db: Awaited<ReturnType<typeof Database.load>>,
  existing: { name: string }[],
  table: string,
  column: string,
  type: string,
): Promise<void> {
  if (existing.some((c) => c.name === column)) return;
  try {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (e) {
    if (!/duplicate column name/i.test(String(e))) throw e;
  }
}

export async function ensureAiSchema(db: Awaited<ReturnType<typeof Database.load>>) {
  await ensureFeeGroupSchema(db);
  await ensureModelGroupSchema(db);
  // 总体用量：跨项目、比任何一个项目活得久（lib/ai/usageRow.ts 的两处 sink）。
  await ensureUsageSchema(db, "global");
  // 端点学到的降级（learnedDb.ts）：不是作者的配置，备份与同步都不带它。
  await ensureLearnedSchema(db);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_standard TEXT NOT NULL DEFAULT 'openai',
      safety_settings TEXT,
      auth_mode TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  // Migrations: columns added to providers after the table shipped.
  const providerCols = await db.select<{ name: string }[]>(`PRAGMA table_info(providers)`);
  await addColumn(db, providerCols, "providers", "safety_settings", "TEXT");
  await addColumn(db, providerCols, "providers", "auth_mode", "TEXT");
  await addColumn(db, providerCols, "providers", "sort_order", "INTEGER");
  // NULL = never saved since platforms existed; read as inferred from the
  // address (resolvePlatform), written the next time the drawer saves the row.
  await addColumn(db, providerCols, "providers", "platform", "TEXT");
  // Routes (channel-model-route-plan.md P1). NULL on a row saved before them:
  // read as the one route its base_url / api_standard describe (legacyEndpoint).
  await addColumn(db, providerCols, "providers", "host", "TEXT");
  await addColumn(db, providerCols, "providers", "endpoints", "TEXT");
  // 计费组：这个渠道下新模型预填的组（feeGroup.ts）。
  await addColumn(db, providerCols, "providers", "default_fee_group_id", "TEXT");
  // 中转站上游前缀表（relayUpstream.ts），JSON 数组。NULL = 没配。
  await addColumn(db, providerCols, "providers", "upstream_prefixes", "TEXT");

  await db.execute(`
    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      price_in REAL NOT NULL DEFAULT 0,
      price_cached_in REAL NOT NULL DEFAULT 0,
      price_out REAL NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      prefix TEXT
    )
  `);

  // Migration: columns added to models after the table's first shipped shape.
  const modelCols = await db.select<{ name: string }[]>(`PRAGMA table_info(models)`);
  await addColumn(db, modelCols, "models", "prefix", "TEXT");
  await addColumn(db, modelCols, "models", "context_size", "INTEGER");
  await addColumn(db, modelCols, "models", "max_output", "INTEGER");
  await addColumn(db, modelCols, "models", "probed_at", "INTEGER");
  await addColumn(db, modelCols, "models", "price_per_image", "REAL");
  await addColumn(db, modelCols, "models", "caps", "TEXT");
  await addColumn(db, modelCols, "models", "reasoning_effort", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_dialect", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_category", "TEXT");
  await addColumn(db, modelCols, "models", "thinking_budget", "INTEGER");
  await addColumn(db, modelCols, "models", "server_tools", "TEXT");
  await addColumn(db, modelCols, "models", "pdf_input", "INTEGER");
  await addColumn(db, modelCols, "models", "temperature", "REAL");
  await addColumn(db, modelCols, "models", "translate_format", "TEXT");
  await addColumn(db, modelCols, "models", "structured_output", "TEXT");
  await addColumn(db, modelCols, "models", "asr_format", "TEXT");
  await addColumn(db, modelCols, "models", "retrieval", "TEXT");
  await addColumn(db, modelCols, "models", "price_per_second", "REAL");
  await addColumn(db, modelCols, "models", "probed_context_size", "INTEGER");
  await addColumn(db, modelCols, "models", "probed_max_output", "INTEGER");
  await addColumn(db, modelCols, "models", "text_verbosity", "TEXT");
  await addColumn(db, modelCols, "models", "vl_high_resolution", "INTEGER");
  await addColumn(db, modelCols, "models", "video_input", "INTEGER");
  await addColumn(db, modelCols, "models", "video_fps", "REAL");
  // P2: the route this model takes, and the other routes' parked fields.
  await addColumn(db, modelCols, "models", "active_route", "TEXT");
  await addColumn(db, modelCols, "models", "routes", "TEXT");
  // 计费组。价格从此不在模型行上（老的 price_* 列留着不删：一台机器可能
  // 从老版本升上来，迁移要读它们；删列还会让老版本读这张表直接失败）。
  await addColumn(db, modelCols, "models", "fee_group_id", "TEXT");
  // 「这一行的旧价格搬进组了」。NULL = 还没搬（包括老版本新加的行）。
  await addColumn(db, modelCols, "models", "fee_migrated", "INTEGER");
  // 这个模型自己选的中转站上游；NULL = 跟随渠道的前缀表。
  await addColumn(db, modelCols, "models", "relay_upstream", "TEXT");

  await db.execute(`
    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      scene TEXT NOT NULL DEFAULT 'system'
    )
  `);

  // Migration: the snippet library's three columns. `group` is a SQL keyword,
  // hence `grp` — the app-side field keeps the readable name.
  const promptCols = await db.select<{ name: string }[]>(`PRAGMA table_info(prompts)`);
  await addColumn(db, promptCols, "prompts", "grp", "TEXT");
  await addColumn(db, promptCols, "prompts", "use_count", "INTEGER");
  await addColumn(db, promptCols, "prompts", "last_used_at", "INTEGER");

  // 表结构就位之后才能搬数据：把模型行上的旧价格列归并成计费组。幂等、
  // 每行一次（`models.fee_migrated`），所以放在这里跑而不是另找一个启动钩子
  // ——凡是读这个库的路径都先过 ensureAiSchema，漏掉哪一条都会读到没价的模型。
  try {
    await migrateModelPricesToFeeGroups(db);
  } catch (e) {
    // 搬不动不该挡住应用启动：模型还在，价暂时读成 0，下次启动再试。
    console.warn("[configDb] 计费组迁移未完成：", e);
  }
  // Same place, same reason: every read of this database passes here first.
  try {
    await migrateThinkingDialects(db);
  } catch (e) {
    // A row left unmigrated thinks by the tables' category (自动) until the next start.
    console.warn("[configDb] 旧思考方言迁移未完成：", e);
  }
}

/**
 * Rewrite every row still carrying a legacy `thinking_dialect` — on the row or
 * in a parked route profile — into a category (`legacyThinking.ts`). The
 * column stays in the schema for older databases, and nothing reads it after
 * this. Idempotent: a migrated row carries no dialect. An old backup is
 * migrated by the same function as it is parsed (`parseConfigBundle`), so it
 * lands the way an upgraded machine does.
 */
export async function migrateThinkingDialects(db: Awaited<ReturnType<typeof Database.load>>): Promise<number> {
  const rows = await db.select<Record<string, unknown>[]>(
    `SELECT id, provider_id, thinking_category, thinking_dialect, active_route, routes FROM models
     WHERE thinking_dialect IS NOT NULL OR routes LIKE '%thinkingDialect%'`,
  );
  if (rows.length === 0) return 0;
  const channels = new Map((await listProviders(db)).map((p) => [p.id, p]));
  let n = 0;
  for (const r of rows) {
    const channel = channels.get(r.provider_id as string);
    let routes: unknown;
    try { routes = typeof r.routes === "string" ? JSON.parse(r.routes) : undefined; } catch { routes = undefined; }
    const pinned = parseRouteFamily(r.active_route);
    const family = pinned ?? (channel ? activeFamily({}, channel) : undefined);
    const out = migrateLegacyThinking({ thinkingCategory: r.thinking_category, thinkingDialect: r.thinking_dialect, routes }, family);
    if (!out) continue;
    const kept = out.routes && typeof out.routes === "object" && Object.keys(out.routes).length ? JSON.stringify(out.routes) : null;
    await db.execute(
      "UPDATE models SET thinking_category = ?, thinking_dialect = NULL, routes = ? WHERE id = ?",
      [out.thinkingCategory ?? null, kept, r.id],
    );
    n++;
  }
  return n;
}
