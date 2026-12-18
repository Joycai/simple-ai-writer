import { describe, expect, it, vi } from "vitest";

vi.mock("../../../i18n", () => ({ default: { t: (k: string) => k, language: "zh-CN" } }));
vi.mock("../../fs/fileio", () => ({
  readFile: vi.fn(async (p: string) => `正文：${p}`),
  writeFile: vi.fn(),
  appendFile: vi.fn(),
  fileExists: vi.fn(async () => true),
  makeDir: vi.fn(),
  readDir: vi.fn(async () => []),
  renamePath: vi.fn(),
  removeFile: vi.fn(),
  writeBinaryFile: vi.fn(),
}));
vi.mock("../../lore/entity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lore/entity")>()),
  readEntityFile: vi.fn(async (dir: string, file: string) => `${dir}/${file} 正文`),
}));

import { readLoreEntity } from "../../agent/tools";
import type { LoreEntity, LoreFacet, LoreIndex } from "../../lore/model";
import { boundFacetImages, seedRoleplayHistory } from "../context";
import { visibleStateIndex } from "../facetState";
import {
  grantConfidantInKnowledge,
  knowledgeFromLegacyBoundPaths,
  removeStalePathFromKnowledge,
  resetPoolEntryOverrides,
  residentPathsForAgent,
  resolveCharacterKnowledge,
  sanitizeKnowledge,
  setPoolCore,
  setPoolEntry,
  setPoolFacetVisibility,
  setPrimaryFacetVisibility,
  switchPrimaryKnowledge,
} from "../knowledge";
import { NO_PERSONA, type AuthorPersona, type RoleKnowledgeConfig, type RoleplayAgent } from "../model";
import { prepareContinuedHistory } from "../run";

function makeFacet(
  file: string,
  title: string,
  opts: Partial<LoreFacet> = {},
): LoreFacet {
  return {
    file,
    title,
    slot: null,
    keys: [],
    group: null,
    priority: 0,
    mode: "auto",
    charCount: 100,
    ...opts,
  };
}

function makeEntity(
  name: string,
  dirPath: string,
  facets: LoreFacet[] = [],
  extra: Partial<LoreEntity> = {},
): LoreEntity {
  return {
    id: name,
    category: "characters",
    dirPath,
    name,
    aliases: [],
    summary: `${name}的概要`,
    collections: [],
    avatarPath: null,
    mdFiles: ["index.md", ...facets.map((f) => f.file)],
    images: [],
    facets,
    ...extra,
  };
}

const HERO = makeEntity("林知微", "/p/.ai-writer/lore/characters/hero", [
  makeFacet("battle.md", "战斗形态", { keys: ["流云"], mode: "auto" }),
  makeFacet("pact.md", "流云契约", { keys: ["神器"], mode: "always" }),
  makeFacet("backstory.md", "旧日师门", { keys: [], mode: "manual" }),
  makeFacet("self-secret.md", "自身秘密", { keys: ["秘密"], mode: "auto", hidden: true }),
]);

const BAI = makeEntity("白石雯", "/p/.ai-writer/lore/characters/bai", [
  makeFacet("public.md", "表面身份", { keys: ["学生"], mode: "auto" }),
  makeFacet("secret.md", "暗线秘密", { keys: ["暗线"], mode: "auto", hidden: true }),
  makeFacet("always.md", "常随特征", { keys: [], mode: "always" }),
]);

const SECT = makeEntity("栖霞门", "/p/.ai-writer/lore/factions/sect", [
  makeFacet("rules.md", "门规", { keys: ["禁令"], mode: "auto" }),
]);

const INDEX: LoreIndex = {
  characters: [HERO, BAI],
  factions: [SECT],
};

function makeAgent(knowledge?: RoleKnowledgeConfig): RoleplayAgent {
  return {
    id: "rp-test-1",
    kind: "character",
    name: "林知微",
    primaryDirPath: HERO.dirPath,
    boundPaths: [],
    knowledge,
    modelId: null,
    areaId: null,
    authorPersona: null,
    createdAt: 0,
    updatedAt: 0,
    turnCount: 0,
    contextHash: null,
  };
}

describe("roleplay character knowledge config", () => {
  it("keeps primary out of pool and migrates facets when switching primary", () => {
    let cfg: RoleKnowledgeConfig = {
      mode: "restricted",
      primaryFacets: { "battle.md": "hidden" },
      pool: [
        { dirPath: HERO.dirPath, core: "resident" },
        { dirPath: BAI.dirPath, core: "default", facets: { "secret.md": "resident" } },
      ],
    };
    cfg = sanitizeKnowledge(cfg, HERO.dirPath);
    expect(cfg.pool.map((e) => e.dirPath)).toEqual([BAI.dirPath]);

    const switched = switchPrimaryKnowledge(cfg, HERO.dirPath, BAI.dirPath);
    expect(switched.pool).toEqual([]);
    expect(switched.primaryFacets).toEqual({ "secret.md": "resident" });
  });

  it("migrates legacy boundPaths losslessly with mode=all", () => {
    const migrated = knowledgeFromLegacyBoundPaths(
      HERO.dirPath,
      [`${HERO.dirPath}#backstory.md`, BAI.dirPath, `${SECT.dirPath}#rules.md`],
      INDEX,
    );
    expect(migrated.mode).toBe("all");
    expect(migrated.primaryFacets).toEqual({ "backstory.md": "resident" });
    expect(migrated.pool).toEqual([
      { dirPath: BAI.dirPath, core: "resident" },
      { dirPath: SECT.dirPath, core: "default", facets: { "rules.md": "resident" } },
    ]);
  });

  it("supports primary facet resident (even manual) and hidden (even always/auto) in seed & continue", async () => {
    const knowledge: RoleKnowledgeConfig = {
      mode: "restricted",
      primaryFacets: {
        "backstory.md": "resident",
        "pact.md": "hidden",
      },
      pool: [],
    };
    const agent = makeAgent(knowledge);
    const seeded = await seedRoleplayHistory({
      agent,
      persona: NO_PERSONA,
      personaCard: "冷静",
      primaryText: "栖霞门小师妹。",
      loreIndex: INDEX,
      firstMessage: "流云的秘密是什么？",
      matchText: "流云的秘密是什么？",
      loreBudgetChars: 4000,
      memory: [],
    });

    // Manual primary facet marked "resident" lands in boundBlock
    expect(seeded.bound.text).toContain("旧日师门");
    expect(seeded.bound.text).toContain(`${HERO.dirPath}/backstory.md 正文`);

    // Auto + self-hidden primary facets appear in seedContext, while "hidden"-overridden always facet is blocked
    const seedMsg = seeded.meta.seedContext?.content as string;
    expect(seedMsg).toContain("战斗形态");
    expect(seedMsg).toContain("自身秘密");
    expect(seedMsg).not.toContain("流云契约");
    expect(seeded.report?.entities[0].droppedFacets.some((d) => d.file === "pact.md" && d.reason === "hidden")).toBe(true);

    // Continued turn also enforces deniedFacets on primary entry
    const cont = await prepareContinuedHistory({
      projectPath: "/p",
      agent,
      loreIndex: INDEX,
      persona: NO_PERSONA,
      history: seeded.messages,
      meta: seeded.meta,
      wire: "再说说神器和门规",
      matchText: "再说说神器和门规",
      loreBudgetChars: 4000,
      areaBudgetChars: 800,
      ceilingTokens: 8000,
      summarize: async () => "",
    });
    expect(cont.loreReport?.entities.some((e) => e.dirPath === SECT.dirPath)).toBe(false);
    const heroReport = cont.loreReport?.entities.find((e) => e.dirPath === HERO.dirPath);
    expect(heroReport?.droppedFacets.some((d) => d.file === "pact.md" && d.reason === "hidden")).toBe(true);
  });

  it("restricts retrieval and tools to pool entries, while respecting core/facet overrides", async () => {
    let knowledge: RoleKnowledgeConfig = { mode: "restricted", pool: [] };
    knowledge = setPoolEntry(knowledge, BAI.dirPath, true, HERO.dirPath);
    knowledge = setPoolCore(knowledge, BAI.dirPath, "resident", HERO.dirPath);
    knowledge = setPoolFacetVisibility(knowledge, BAI.dirPath, "secret.md", "resident", HERO.dirPath);
    knowledge = setPoolFacetVisibility(knowledge, BAI.dirPath, "always.md", "hidden", HERO.dirPath);

    const agent = makeAgent(knowledge);
    const resolved = resolveCharacterKnowledge(agent, INDEX, NO_PERSONA);

    // Out-of-pool SECT is excluded from effectiveIndex
    expect(resolved.effectiveIndex.characters.map((e) => e.dirPath)).toEqual([HERO.dirPath, BAI.dirPath]);
    expect(resolved.effectiveIndex.factions).toEqual([]);

    // Pool entry core + resident secret facet enter boundBlock; hidden always facet is isolated from tools
    const seeded = await seedRoleplayHistory({
      agent,
      persona: NO_PERSONA,
      personaCard: "",
      primaryText: "栖霞门小师妹。",
      loreIndex: INDEX,
      firstMessage: "白石雯还是学生吗",
      matchText: "白石雯还是学生吗",
      loreBudgetChars: 4000,
      memory: [],
    });
    expect(seeded.bound.text).toContain("白石雯");
    expect(seeded.bound.text).toContain("暗线秘密");

    const seedMsg = seeded.meta.seedContext?.content as string;
    expect(seedMsg).toContain("表面身份");
    expect(seedMsg).not.toContain("常随特征");

    // Tool call on restricted effectiveIndex cannot find SECT and cannot read hidden facet on BAI or HERO
    const sectTool = await readLoreEntity("tc1", "栖霞门", resolved.effectiveIndex, "none", undefined, undefined, false, resolved.hiddenAccess);
    expect(sectTool.content).toContain("not found");

    const baiHiddenTool = await readLoreEntity("tc2", "白石雯", resolved.effectiveIndex, "none", "always.md", undefined, false, resolved.hiddenAccess);
    expect(baiHiddenTool.content).toContain("does not exist");

    const baiSecretTool = await readLoreEntity("tc3", "白石雯", resolved.effectiveIndex, "none", "secret.md", undefined, false, resolved.hiddenAccess);
    expect(baiSecretTool.content).toContain(`${BAI.dirPath}/secret.md 正文`);
  });

  it("temporarily includes author lore persona into restricted pool with default rules only when absent", async () => {
    const knowledge: RoleKnowledgeConfig = { mode: "restricted", pool: [] };
    const agent = makeAgent(knowledge);
    const persona: AuthorPersona = { mode: "lore", dirPath: BAI.dirPath, prompt: "" };

    const resolved = resolveCharacterKnowledge(agent, INDEX, persona);
    expect(resolved.temporaryPersonaDir).toBe(BAI.dirPath);
    expect(resolved.effectiveIndex.characters.map((e) => e.dirPath)).toContain(BAI.dirPath);
    expect(resolved.effectiveIndex.factions).toEqual([]);

    const seeded = await seedRoleplayHistory({
      agent,
      persona,
      personaCard: "",
      primaryText: "栖霞门小师妹。",
      loreIndex: INDEX,
      firstMessage: "白石雯走进门来。",
      matchText: "白石雯走进门来。",
      loreBudgetChars: 4000,
      memory: [],
    });
    expect(seeded.temporaryPersonaDir).toBe(BAI.dirPath);
    const seedMsg = seeded.meta.seedContext?.content as string;
    // Default rules apply: core + always facet inject; foreign hidden facet stays isolated
    expect(seedMsg).toContain("常随特征");
    expect(seedMsg).not.toContain("暗线秘密");

    // When BAI is already in pool with custom hidden/resident settings, it is NOT marked temporary and keeps custom config
    const customAgent = makeAgent(setPoolFacetVisibility(knowledge, BAI.dirPath, "always.md", "hidden", HERO.dirPath));
    const resolvedCustom = resolveCharacterKnowledge(customAgent, INDEX, persona);
    expect(resolvedCustom.temporaryPersonaDir).toBeNull();
    expect(resolvedCustom.hiddenAccess?.deniedFacets?.has(`${BAI.dirPath}#always.md`.toLowerCase())).toBe(true);
  });

  it("strips character-hidden facets from primary entry in visibleStateIndex", async () => {
    const hiddenHero: RoleplayAgent = makeAgent(
      setPrimaryFacetVisibility({ mode: "restricted", pool: [] }, "battle.md", "hidden", HERO.dirPath),
    );
    const { visible, hidden } = await visibleStateIndex(hiddenHero, INDEX, "");
    const heroOut = visible.characters.find((e) => e.dirPath === HERO.dirPath)!;
    expect(heroOut.facets.map((f) => f.file)).not.toContain("battle.md");
    expect(hidden.has(`${HERO.dirPath}#battle.md`)).toBe(true);
  });

  it("handles quick confidant grant and stale path removal cleanly", () => {
    const base = makeAgent({ mode: "restricted", pool: [] });
    const granted = grantConfidantInKnowledge(base, INDEX, BAI.dirPath, "secret.md");
    expect(residentPathsForAgent({ ...base, knowledge: granted }, INDEX)).toEqual([`${BAI.dirPath}#secret.md`]);

    const clearedFacet = removeStalePathFromKnowledge({ ...base, knowledge: granted }, INDEX, `${BAI.dirPath}#secret.md`);
    expect(clearedFacet.pool).toEqual([{ dirPath: BAI.dirPath, core: "default" }]);

    const clearedEntry = removeStalePathFromKnowledge({ ...base, knowledge: clearedFacet }, INDEX, BAI.dirPath);
    expect(clearedEntry.pool).toEqual([]);
  });

  it("prunes empty override entries in mode=all while keeping on-demand pool entries in mode=restricted", () => {
    const allCfg: RoleKnowledgeConfig = {
      mode: "all",
      pool: [{ dirPath: BAI.dirPath, core: "resident", facets: { "public.md": "hidden" } }],
    };
    expect(resetPoolEntryOverrides(allCfg, BAI.dirPath, HERO.dirPath).pool).toEqual([]);

    const restrictedCfg: RoleKnowledgeConfig = {
      mode: "restricted",
      pool: [{ dirPath: BAI.dirPath, core: "resident", facets: { "public.md": "hidden" } }],
    };
    expect(resetPoolEntryOverrides(restrictedCfg, BAI.dirPath, HERO.dirPath).pool).toEqual([
      { dirPath: BAI.dirPath, core: "default" },
    ]);
  });

  it("preserves bare directories containing # when migrating legacy boundPaths without loreIndex", () => {
    const dirWithHash = "/p/.ai-writer/lore/world/room#1";
    const migrated = knowledgeFromLegacyBoundPaths(HERO.dirPath, [dirWithHash, `${BAI.dirPath}#secret.md`]);
    expect(migrated.pool).toEqual([
      { dirPath: dirWithHash, core: "resident" },
      { dirPath: BAI.dirPath, core: "default", facets: { "secret.md": "resident" } },
    ]);
  });

  it("excludes hidden-isolated bound facets from boundFacetImages", async () => {
    const imgIndex: LoreIndex = {
      characters: [
        HERO,
        {
          ...BAI,
          images: [{ id: "sec-img", file: "secret.png", absPath: `${BAI.dirPath}/secret.png`, desc: "密信", slot: null }],
          facets: BAI.facets.map((f) =>
            f.file === "secret.md" ? { ...f, imageIds: ["sec-img"], modelImageIds: ["sec-img"] } : f),
        },
      ],
    };
    const agent = makeAgent({
      mode: "restricted",
      pool: [{ dirPath: BAI.dirPath, core: "default", facets: { "secret.md": "resident" } }],
    });
    const seeded = await seedRoleplayHistory({
      agent,
      persona: NO_PERSONA,
      personaCard: "",
      primaryText: "栖霞门小师妹。",
      loreIndex: imgIndex,
      firstMessage: "看看白石雯",
      matchText: "看看白石雯",
      loreBudgetChars: 4000,
      memory: [],
    });
    const allowed = resolveCharacterKnowledge(agent, imgIndex, NO_PERSONA).hiddenAccess;
    expect(boundFacetImages(seeded.meta, imgIndex, allowed)).toHaveLength(1);

    const hiddenAgent = makeAgent({
      mode: "restricted",
      pool: [{ dirPath: BAI.dirPath, core: "default", facets: { "secret.md": "hidden" } }],
    });
    const denied = resolveCharacterKnowledge(hiddenAgent, imgIndex, NO_PERSONA).hiddenAccess;
    expect(boundFacetImages(seeded.meta, imgIndex, denied)).toEqual([]);
  });
});
