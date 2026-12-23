/**
 * Generate `models/index.json` from repo-root `models/*.json` packs.
 *
 * Run via `pnpm models:index` whenever a built-in model pack is added or edited.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MODELS_DIR = join(ROOT, "models");
const INDEX_FILE = join(MODELS_DIR, "index.json");
const RESERVED = new Set(["index.json", "schema.json"]);
const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/;

function main() {
  const files = readdirSync(MODELS_DIR)
    .filter((f) => f.endsWith(".json") && !f.startsWith(".") && !RESERVED.has(f))
    .sort((a, b) => a.localeCompare(b));

  const seenIds = new Set();
  const packs = [];

  for (const file of files) {
    const fullPath = join(MODELS_DIR, file);
    const buf = readFileSync(fullPath);
    const text = buf.toString("utf-8");
    const parsed = JSON.parse(text);
    if (parsed?.schemaVersion !== 1 || !parsed?.pack) {
      throw new Error(`${file}: expected schemaVersion 1 with pack metadata`);
    }
    const { id, vendor, family, name, desc, version, checkedAt } = parsed.pack;
    if (typeof id !== "string" || !SAFE_ID.test(id)) {
      throw new Error(`${file}: invalid pack.id "${id}"`);
    }
    if (file !== `${id}.json`) {
      throw new Error(`${file}: filename must match pack.id (${id}.json)`);
    }
    if (seenIds.has(id)) {
      throw new Error(`${file}: duplicate pack.id "${id}"`);
    }
    seenIds.add(id);
    if (!Array.isArray(parsed.models)) {
      throw new Error(`${file}: missing models array`);
    }
    const entry = {
      id,
      file,
      vendor,
      ...(family ? { family } : {}),
      name,
      ...(desc ? { desc } : {}),
      version,
      modelCount: parsed.models.length,
      ...(checkedAt ? { checkedAt } : {}),
      size: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
    packs.push(entry);
  }

  const index = {
    schemaVersion: 1,
    packs,
  };
  writeFileSync(INDEX_FILE, `${JSON.stringify(index, null, 2)}\n`, "utf-8");
  console.log(`Wrote models/index.json with ${packs.length} pack(s).`);
}

main();
