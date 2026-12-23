import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MODEL_FILE_EXT, RESERVED_MODEL_FILES, validateModelPackText } from "../modelCatalog";

const MODELS_DIR = fileURLToPath(new URL("../../../../models/", import.meta.url));
const packFiles = readdirSync(MODELS_DIR)
  .filter((f) => f.endsWith(MODEL_FILE_EXT) && !f.startsWith(".") && !RESERVED_MODEL_FILES.has(f))
  .sort((a, b) => a.localeCompare(b));

interface ModelIndexEntry {
  id: string;
  file: string;
  vendor: string;
  family?: string;
  name: string;
  desc?: { zh: string; en: string };
  version: string;
  modelCount: number;
  checkedAt?: string;
  size: number;
  sha256: string;
}

interface ModelIndexFile {
  schemaVersion: number;
  packs: ModelIndexEntry[];
}

describe("models/ — built-in model packs", () => {
  it("ships valid packs with unique pack IDs and unique model IDs", () => {
    expect(packFiles.length).toBeGreaterThan(0);
    const seenPackIds = new Set<string>();
    const seenModelIds = new Set<string>();

    for (const file of packFiles) {
      const text = readFileSync(MODELS_DIR + file, "utf-8");
      const { pack, problems } = validateModelPackText(text, file);
      expect(problems, file).toEqual([]);
      expect(pack, file).not.toBeNull();
      expect(file).toBe(`${pack!.pack.id}${MODEL_FILE_EXT}`);
      expect(seenPackIds.has(pack!.pack.id), `duplicate pack id ${pack!.pack.id}`).toBe(false);
      seenPackIds.add(pack!.pack.id);

      for (const m of pack!.models) {
        expect(seenModelIds.has(m.id), `duplicate model id ${m.id} in ${file}`).toBe(false);
        seenModelIds.add(m.id);
        if (m.preset !== false) {
          expect(m.type ?? pack!.defaults?.type, `${file}:${m.id} must have a type`).toBeTruthy();
        }
      }
    }
  });
});

describe("models/index.json — downloadable catalog manifest", () => {
  const index = JSON.parse(readFileSync(MODELS_DIR + "index.json", "utf-8")) as ModelIndexFile;

  it("uses schemaVersion 1 with entries matching all built-in pack files", () => {
    expect(index.schemaVersion).toBe(1);
    const indexedFiles = index.packs.map((p) => p.file).sort((a, b) => a.localeCompare(b));
    expect(indexedFiles).toEqual(packFiles);
  });

  for (const entry of index.packs) {
    it(`${entry.file} matches on-disk metadata, size, and sha256`, () => {
      const buf = readFileSync(MODELS_DIR + entry.file);
      const { pack, problems } = validateModelPackText(buf.toString("utf-8"), entry.file);
      expect(problems).toEqual([]);
      expect(pack).not.toBeNull();
      expect(entry.id).toBe(pack!.pack.id);
      expect(entry.file).toBe(`${entry.id}${MODEL_FILE_EXT}`);
      expect(entry.vendor).toBe(pack!.pack.vendor);
      expect(entry.family).toBe(pack!.pack.family);
      expect(entry.name).toBe(pack!.pack.name);
      expect(entry.desc).toEqual(pack!.pack.desc);
      expect(entry.version).toBe(pack!.pack.version);
      expect(entry.modelCount).toBe(pack!.models.length);
      expect(entry.checkedAt).toBe(pack!.pack.checkedAt);
      expect(entry.size).toBe(buf.length);
      expect(entry.sha256).toBe(createHash("sha256").update(buf).digest("hex"));
    });
  }
});
