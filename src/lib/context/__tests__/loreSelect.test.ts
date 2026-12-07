import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  selectLore,
  galleryNotice,
  rankAutoMatches,
  DEFAULT_LORE_BUDGET_CHARS,
  GALLERY_BUDGET_SHARE,
  MAX_AUTO_LORE_ENTITIES,
  MAX_REFS_PER_ENTITY,
} from "../loreSelect";
import { collectCiteTargets } from "../../lore/citations";
import { parseFacetMeta, serializeFacetFrontmatter } from "../../lore/entity";
import type { LoreEntity, LoreFacet, LoreIndex } from "../../lore";

// Mock file I/O so entity/facet bodies load without a Tauri backend.
// entity.ts (imported for parseFacetMeta) destructures more names than
// loreSelect uses, so every export it touches must exist on the mock.
const files = new Map<string, string>();
vi.mock("../../fs/fileio", () => ({
  readFile: async (path: string) => {
    const content = files.get(path);
    if (content == null) throw new Error(`no such file: ${path}`);
    return content;
  },
  writeFile: vi.fn(),
  writeBinaryFile: vi.fn(),
  readDir: vi.fn(),
  makeDir: vi.fn(),
  fileExists: vi.fn(),
  renamePath: vi.fn(),
  removeFile: vi.fn(),
}));

const ARIA = "/proj/.ai-writer/lore/characters/aria";

function facet(partial: Partial<LoreFacet> & { file: string; title: string }): LoreFacet {
  return { slot: null, keys: [], group: null, priority: 0, mode: "auto", charCount: 0, ...partial };
}

function entity(partial: Partial<LoreEntity> & { dirPath: string; name: string }): LoreEntity {
  return {
    id: partial.dirPath.split("/").pop()!,
    category: "characters",
    aliases: [],
    summary: "",
    avatarPath: null,
    mdFiles: [],
    images: [],
    facets: [],
    ...partial,
  } as LoreEntity;
}

function makeIndex(): LoreIndex {
  return {
    characters: [
      entity({
        dirPath: ARIA,
        name: "Aria",
        aliases: ["the Songbird"],
        summary: "北境骑士团副团长",
        facets: [
          facet({ file: "outfit-armor.md", title: "战甲形象", keys: ["战甲", "battle"], group: "outfit", priority: 2 }),
          facet({ file: "outfit-casual.md", title: "便装形象", keys: ["便装", "tavern"], group: "outfit", priority: 1 }),
          facet({ file: "backstory.md", title: "背景故事", keys: ["童年"] }),
          facet({ file: "secret.md", title: "隐藏设定", mode: "manual" }),
          facet({ file: "voice.md", title: "语言习惯", mode: "always" }),
        ],
      }),
      entity({ dirPath: "/proj/.ai-writer/lore/characters/bran", name: "Bran" }),
    ],
  };
}

beforeEach(() => {
  files.clear();
  files.set(`${ARIA}/index.md`, "---\nname: Aria\n---\nAria is a bard.");
  files.set(`${ARIA}/outfit-armor.md`, "---\nfacet: 战甲形象\n---\nSilver plate armor.");
  files.set(`${ARIA}/outfit-casual.md`, "---\nfacet: 便装形象\n---\nLinen dress.");
  files.set(`${ARIA}/backstory.md`, "---\nfacet: 背景故事\n---\nOrphaned young.");
  files.set(`${ARIA}/secret.md`, "---\nfacet: 隐藏设定\n---\nShe is the lost heir.");
  files.set(`${ARIA}/voice.md`, "---\nfacet: 语言习惯\n---\nSpeaks tersely.");
  files.set("/proj/.ai-writer/lore/characters/bran/index.md", "Bran is a smith.");
});

describe("selectLore — layered activation", () => {
  it("injects summary + core for a matched entity; facets stay out without keys", async () => {
    const { text, report } = await selectLore("Aria walked in.", makeIndex(), []);
    expect(text).toContain("## Aria");
    expect(text).toContain("北境骑士团副团长");
    expect(text).toContain("Aria is a bard.");
    expect(text).not.toContain("Silver plate armor.");
    expect(text).not.toContain("Orphaned young.");
    // always-mode facet rides along with the entity match
    expect(text).toContain("Speaks tersely.");
    // manual-mode facet never auto-fires
    expect(text).not.toContain("lost heir");
    const aria = report.entities.find((e) => e.name === "Aria")!;
    expect(aria.droppedFacets).toContainEqual({ file: "secret.md", title: "隐藏设定", reason: "manual-only" });
    expect(aria.droppedFacets.some((d) => d.file === "backstory.md" && d.reason === "no-key")).toBe(true);
  });

  it("activates a facet via secondary key AND entity match (frontmatter stripped)", async () => {
    const { text, report } = await selectLore("Aria drew her sword for battle.", makeIndex(), []);
    expect(text).toContain("### 战甲形象");
    expect(text).toContain("Silver plate armor.");
    expect(text).not.toContain("facet: 战甲形象"); // frontmatter must not leak
    const aria = report.entities.find((e) => e.name === "Aria")!;
    const armor = aria.layers.find((l) => l.file === "outfit-armor.md")!;
    expect(armor.matchedKeys).toEqual(["battle"]);
  });

  it("does NOT activate facets when only the key matches but the entity doesn't", async () => {
    const { text } = await selectLore("A battle raged somewhere.", makeIndex(), []);
    expect(text).not.toContain("Silver plate armor.");
    expect(text).not.toContain("## Aria");
  });

  it("retrieves both mentioned outfits and uses priority for budget order", async () => {
    const { text } = await selectLore("Aria left the tavern for battle.", makeIndex(), []);
    expect(text).toContain("Linen dress.");
    expect(text.indexOf("Silver plate armor.")).toBeLessThan(text.indexOf("Linen dress."));
  });

  it("retrieves a state member by inference even when no name or key was repeated", async () => {
    const { text } = await selectLore("She changed back.", makeIndex(), [], undefined, {
      stateFacets: new Set([`${ARIA}#outfit-casual.md`, `${ARIA}#secret.md`]),
    });
    expect(text).toContain("Linen dress.");
    expect(text).not.toContain("She is the lost heir.");
  });

  it("facet pin implies its entity: summary + core ride along", async () => {
    // Match target mentions nobody — only the pin brings Aria in.
    const { text, report } = await selectLore("A quiet morning.", makeIndex(), [
      `${ARIA}#secret.md`,
    ]);
    expect(text).toContain("## Aria");
    expect(text).toContain("Aria is a bard.");
    expect(text).toContain("She is the lost heir."); // manual facet, pinned in
    expect(report.entities[0].reason).toBe("pinned");
  });

  it("skips stale pins whose entity no longer exists", async () => {
    const { text, report } = await selectLore("Nothing here.", makeIndex(), [
      "/proj/.ai-writer/lore/characters/deleted",
    ]);
    expect(text).toBe("");
    expect(report.entities).toHaveLength(0);
  });

  it("skips a facet pin whose facet file was deleted — no invisible entity pin", async () => {
    const { text, report } = await selectLore("Nothing here.", makeIndex(), [
      `${ARIA}#deleted-facet.md`,
    ]);
    expect(text).toBe("");
    expect(report.entities).toHaveLength(0);
  });

  it("treats a raw pin matching an entity dirPath verbatim as an entity pin even with '#' in the path", async () => {
    const dir = "/proj/.ai-writer/lore/characters/route_#7";
    const index: LoreIndex = {
      characters: [entity({ dirPath: dir, name: "Route Seven" })],
    };
    files.set(`${dir}/index.md`, "A haunted road.");
    const { text, report } = await selectLore("Nothing here.", index, [dir]);
    expect(text).toContain("A haunted road.");
    expect(report.entities[0].reason).toBe("pinned");
  });

  it("drops a facet whole when it exceeds the remaining budget (never truncates)", async () => {
    files.set(`${ARIA}/outfit-armor.md`, `---\nfacet: 战甲形象\n---\n${"甲".repeat(5000)}`);
    const budget = 200 + "Aria is a bard.".length + 60;
    const { text, report } = await selectLore("Aria rode to battle.", makeIndex(), [], budget);
    expect(text).toContain("Aria is a bard.");
    expect(text).not.toContain("甲甲甲");
    const aria = report.entities.find((e) => e.name === "Aria")!;
    expect(aria.droppedFacets.some((d) => d.file === "outfit-armor.md" && d.reason === "budget")).toBe(true);
  });

  it("truncates an oversized core at a paragraph boundary", async () => {
    files.set(`${ARIA}/index.md`, `para one.\n\n${"long ".repeat(500)}`);
    const { text, report } = await selectLore("Aria smiled.", makeIndex(), [], 120);
    expect(text).toContain("para one.");
    expect(text).not.toContain("long long");
    const core = report.entities[0].layers.find((l) => l.kind === "core")!;
    expect(core.truncated).toBe(true);
  });

  it("keeps summaries even when the budget is exhausted (L0 guarantee)", async () => {
    const { text } = await selectLore("Aria smiled.", makeIndex(), [], 10);
    expect(text).toContain("北境骑士团副团长");
  });

  it("handles legacy entities without facet fields (regression guard)", async () => {
    const index = {
      characters: [
        { name: "Bran", aliases: [], dirPath: "/proj/.ai-writer/lore/characters/bran" },
      ],
    } as unknown as LoreIndex;
    const { text } = await selectLore("Bran hammered.", index, []);
    expect(text).toContain("Bran is a smith.");
  });

  it("reports budget accounting", async () => {
    const { report } = await selectLore("Aria smiled.", makeIndex(), []);
    expect(report.budgetChars).toBe(DEFAULT_LORE_BUDGET_CHARS);
    expect(report.usedChars).toBeGreaterThan(0);
    expect(report.usedChars).toBeLessThanOrEqual(DEFAULT_LORE_BUDGET_CHARS);
  });
});

/**
 * The gallery notice (L0.5).
 *
 * What it guards is a hole, not a feature: an entity used to be injected with
 * no hint that it had pictures at all, so a model holding its whole text had no
 * reason to call read_lore_entity again and never learned the gallery existed.
 * The line is the only thing that closes that — and it must stay *words*, since
 * base64 on every match is the cost read_lore_entity already refuses.
 */
describe("selectLore — gallery notice", () => {
  const withImages = () => {
    const index = makeIndex();
    const aria = index.characters![0] as LoreEntity;
    (aria as { avatarPath: string | null }).avatarPath = `${ARIA}/avatar.png`;
    (aria as { images: LoreEntity["images"] }).images = [
      { file: "portrait.png", desc: "银发，黑色立领窄袖劲装，左手按剑。", slot: "portrait", absPath: `${ARIA}/portrait.png` },
      { file: "scar.png", desc: "", slot: null, absPath: `${ARIA}/scar.png` },
    ] as LoreEntity["images"];
    return index;
  };

  it("names the pictures and what they show, and never carries the pictures", async () => {
    const { text, report } = await selectLore("Aria walked in.", withImages(), []);
    expect(text).toMatch(/配图|Images/);
    expect(text).toContain("avatar.png");
    expect(text).toContain("portrait.png（银发，黑色立领窄袖劲装，左手按剑。）");
    expect(text).toContain("scar.png"); // no description — the filename alone
    expect(text).not.toContain("data:image"); // words, never pixels
    const layer = report.entities[0].layers.find((l) => l.kind === "gallery")!;
    expect(layer.count).toBe(3);
    expect(layer.chars).toBeGreaterThan(0);
  });

  it("sits above the core, not under the last facet", async () => {
    const { text } = await selectLore("Aria walked in.", withImages(), []);
    expect(text.indexOf("portrait.png")).toBeLessThan(text.indexOf("Aria is a bard."));
  });

  it("says nothing at all for an entity with no pictures", async () => {
    const { text, report } = await selectLore("Bran hammered.", makeIndex(), []);
    expect(text).not.toMatch(/配图|Images:/);
    const bran = report.entities.find((e) => e.name === "Bran")!;
    expect(bran.layers.some((l) => l.kind === "gallery")).toBe(false);
    expect(bran.droppedImages).toBeUndefined();
  });

  it("survives a core long enough to eat the whole budget", async () => {
    files.set(`${ARIA}/index.md`, `---\nname: Aria\n---\n${"甲".repeat(5000)}`);
    const { text } = await selectLore("Aria walked in.", withImages(), [], 600);
    expect(text).toContain("portrait.png");
  });

  it("drops the notice — reported — once the gallery share is spent", async () => {
    const index = makeIndex();
    // Every entity carries an identical gallery, so the share runs out part-way.
    for (const e of index.characters!) {
      (e as { images: LoreEntity["images"] }).images = [
        { file: "a.png", desc: "x".repeat(200), slot: null, absPath: `${e.dirPath}/a.png` },
      ] as LoreEntity["images"];
    }
    const budget = 300;
    const { report } = await selectLore("Aria and Bran met.", index, [], budget);
    const injected = report.entities.filter((e) => e.layers.some((l) => l.kind === "gallery"));
    const dropped = report.entities.filter((e) => e.droppedImages);
    expect(injected.length).toBe(1); // one notice fits inside 20% of 300 chars
    expect(dropped.length).toBe(1);
    expect(dropped[0].droppedImages).toBe(1);
    expect(dropped[0].name).toBe("Bran"); // first come, first served
    expect(budget * GALLERY_BUDGET_SHARE).toBeLessThan(2 * 60);
  });

  it("bounds one entity's notice however big its gallery is", () => {
    const many = entity({
      dirPath: ARIA,
      name: "Aria",
      images: Array.from({ length: 30 }, (_, i) => ({
        file: `still-${i}.png`,
        desc: "描述".repeat(60),
        slot: null,
        absPath: `${ARIA}/still-${i}.png`,
      })) as LoreEntity["images"],
    });
    const { text, count } = galleryNotice(many);
    expect(count).toBe(30);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).toContain("still-0.png");
    expect(text).not.toContain("still-29.png");
    expect(text).toMatch(/29|另有|more/);
  });

  it("leaves the image slot out of the injected text (slots never inject)", () => {
    const { text } = galleryNotice(entity({
      dirPath: ARIA,
      name: "Aria",
      images: [{ file: "p.png", desc: "银发", slot: "portrait", absPath: `${ARIA}/p.png` }] as LoreEntity["images"],
    }));
    expect(text).toContain("p.png");
    expect(text).not.toContain("portrait");
  });
});

describe("selectLore — facet image references", () => {
  const withLinkedOutfits = () => {
    const index = makeIndex();
    const aria = index.characters![0] as LoreEntity;
    aria.facets[0].imageIds = ["armor"];
    aria.facets[0].modelImageIds = ["armor"];
    aria.facets[1].imageIds = ["casual"];
    aria.facets[1].modelImageIds = ["casual"];
    aria.images = [
      { id: "armor", file: "armor.png", desc: "A knight's armor", slot: null, absPath: `${ARIA}/armor.png` },
      { id: "casual", file: "casual.png", desc: "A linen dress", slot: null, absPath: `${ARIA}/casual.png` },
      { file: "portrait.png", desc: "A portrait", slot: null, absPath: `${ARIA}/portrait.png` },
    ];
    return index;
  };

  it("keeps linked image names and captions out of the general gallery notice", async () => {
    const result = await selectLore("Aria walks in.", withLinkedOutfits(), []);
    expect(result.text).toContain("portrait.png");
    expect(result.text).not.toMatch(/armor\.png|casual\.png|knight's armor|A linen dress/);
    expect(result.facetImages).toBeUndefined();
  });

  it("follows the admitted state members independently in the same group", async () => {
    const armor = `${ARIA}#outfit-armor.md`;
    const casual = `${ARIA}#outfit-casual.md`;
    const result = await selectLore("Aria walks in.", withLinkedOutfits(), [], undefined, {
      stateFacets: new Set([armor, casual]),
    });
    expect(result.facetImages?.map((image) => image.imageId)).toEqual(["armor", "casual"]);

    const hidden = await selectLore("Aria goes to battle.", withLinkedOutfits(), [], undefined, {
      stateFacets: new Set([casual]), skipFacets: new Set([armor]),
    });
    expect(hidden.facetImages?.map((image) => image.imageId)).toEqual(["casual"]);
  });

  it("excludes display-only links even when their facet is admitted", async () => {
    const index = withLinkedOutfits();
    index.characters![0].facets[0].imageIds!.push("display");
    index.characters![0].images!.push({
      id: "display", file: "display.png", desc: "Display-only caption",
      slot: null, absPath: `${ARIA}/display.png`,
    });
    const result = await selectLore("Aria walks to battle.", index, []);
    expect(result.text).toContain("Silver plate armor.");
    expect(result.text).not.toMatch(/display\.png|Display-only caption/);
    expect(result.facetImages?.map((image) => image.imageId)).toEqual(["armor"]);
  });

  it("reuses the historical body only when the facet activates again", async () => {
    const options = { excludeFacets: new Set([`${ARIA}#outfit-armor.md`]) };
    const eligible = await selectLore("Aria walks to battle.", withLinkedOutfits(), [], undefined, options);
    expect(eligible.text).not.toContain("Silver plate armor.");
    expect(eligible.facetImages?.map((image) => image.imageId)).toEqual(["armor"]);
    const inactive = await selectLore("Aria visits a tavern.", withLinkedOutfits(), [], undefined, options);
    expect(inactive.facetImages?.map((image) => image.imageId)).toEqual(["casual"]);
  });

  it("withholds images when the facet text would exceed the lore budget", async () => {
    const result = await selectLore("Aria walks to battle.", withLinkedOutfits(), [], 30);
    expect(result.facetImages).toBeUndefined();
    expect(result.report.entities[0].droppedFacets).toContainEqual(expect.objectContaining({
      file: "outfit-armor.md", reason: "budget",
    }));
  });

  it("uses the public member label for an identified outfit on an unidentified person", async () => {
    const armor = `${ARIA}#outfit-armor.md`;
    const result = await selectLore("I see the armor.", withLinkedOutfits(), [], undefined, {
      unidentifiedDirs: new Set([ARIA]), stateFacets: new Set([armor]),
      stateMemberLabels: new Map([[armor, "observed armor"]]),
    });
    expect(result.text).not.toMatch(/Aria|portrait\.png|Linen dress/);
    expect(result.facetImages).toMatchObject([{ entityLabel: null, facetTitle: "observed armor", imageId: "armor" }]);
    const noPublicLabel = await selectLore("I see the armor.", withLinkedOutfits(), [], undefined, {
      unidentifiedDirs: new Set([ARIA]), stateFacets: new Set([armor]),
    });
    expect(noPublicLabel.facetImages).toBeUndefined();
  });
});

describe("indexed pin paths", () => {
  it.each([
    ["drive", "D:/Draft#1/Characters/Aria#2", String.raw`d:\DRAFT#1\characters\ARIA#2`, "LOOK#1.MD"],
    ["UNC", "//Server/Books#1/Aria#2", String.raw`\\server\BOOKS#1\aria#2`, "LOOK#1.MD"],
    ["POSIX", String.raw`/Draft#1/Aria\Book#2`, String.raw`/Draft#1/Aria\Book#2`, "Look#1.md"],
  ])("injects the scoped-out core or exact facet on %s", async (_kind, dir, pin, file) => {
    const index = { characters: [entity({ dirPath: dir, name: "A", collections: ["Elsewhere"],
      facets: [facet({ file: "Look#1.md", title: "Look", mode: "manual" })] })] };
    files.set(dir + "/index.md", "Pinned core.");
    files.set(dir + "/Look#1.md", "Pinned member.");
    const get = (raw: string) => selectLore("", index, [raw], 500, { scope: ["Here"] });
    const core = await get(pin);
    expect(core.text).toContain("Pinned core.");
    expect(core.text).not.toContain("Pinned member.");
    expect((await get(pin + "#" + file)).text).toContain("Pinned member.");
    expect((await get(pin + "#deleted.md")).text).toBe("");
    if (_kind === "POSIX") expect((await get(pin.toLowerCase())).text).toBe("");
  });
});

describe("parseFacetMeta", () => {
  it("parses a full facet frontmatter", () => {
    const raw = `---\nfacet: 战甲形象\nkeys: [战甲, 板甲]\ngroup: outfit\npriority: 2\nmode: manual\n---\nBody text.`;
    expect(parseFacetMeta(raw, "outfit-armor.md")).toEqual({
      file: "outfit-armor.md",
      title: "战甲形象",
      slot: null,
      keys: ["战甲", "板甲"],
      group: "outfit",
      priority: 2,
      mode: "manual",
      charCount: "Body text.".length,
    });
  });

  it("round-trips a title/group that would otherwise parse as JSON, and apostrophe keys", () => {
    const meta = {
      title: "[1]",
      keys: ["a, b", "Zoe's"],
      group: "[x]",
      priority: 0,
      mode: "auto" as const,
    };
    const parsed = parseFacetMeta(serializeFacetFrontmatter(meta) + "\nB.", "f.md")!;
    expect(parsed.title).toBe("[1]");
    expect(parsed.keys).toEqual(["a, b", "Zoe's"]);
    expect(parsed.group).toBe("[x]");
  });

  it("round-trips through serializeFacetFrontmatter (CJK keys, commas, quotes)", () => {
    const meta = {
      title: "战甲形象",
      keys: ["战甲", "plate, armor", '带"引号"的'],
      group: "outfit",
      priority: 2,
      mode: "manual" as const,
    };
    const raw = serializeFacetFrontmatter(meta) + "\nBody.";
    const parsed = parseFacetMeta(raw, "f.md")!;
    expect(parsed.title).toBe(meta.title);
    expect(parsed.keys).toEqual(meta.keys);
    expect(parsed.group).toBe("outfit");
    expect(parsed.priority).toBe(2);
    expect(parsed.mode).toBe("manual");
    expect(parsed.charCount).toBe("Body.".length);
  });

  it("returns null for non-facet files and defaults partial frontmatter", () => {
    expect(parseFacetMeta("just an attachment", "notes.md")).toBeNull();
    expect(parseFacetMeta("---\nname: x\n---\nbody", "notes.md")).toBeNull();
    const minimal = parseFacetMeta("---\nfacet: 特征\n---\nb", "f.md")!;
    expect(minimal).toMatchObject({ keys: [], group: null, priority: 0, mode: "auto" });
  });
});

/**
 * The facet `slot` field — a facet's place in its category's type schema
 * (docs/feature/lore/lore-entry-type-plan.md). Two things are being pinned here: the value
 * survives a round-trip *including* one no enabled pack declares, and it changes
 * nothing about injection. The second is the invariant the whole "disabling a
 * pack degrades an entry instead of altering it" promise rests on, and it is the
 * kind that breaks silently — no error, just a different prompt.
 */
describe("facet slot (type schema)", () => {
  const meta = (slot?: string) => ({
    title: "外貌", slot, keys: [], group: null, priority: 0, mode: "auto" as const,
  });

  it("round-trips, and keeps a slot no pack declares", () => {
    expect(parseFacetMeta(`---\nfacet: 外貌\nslot: appearance\n---\nTall.`, "a.md")!.slot)
      .toBe("appearance");
    // A slot whose declaring pack is disabled must come back verbatim when it
    // is re-enabled, so the scan may not "clean up" what it can't resolve.
    expect(parseFacetMeta(`---\nfacet: x\nslot: 未知槽位\n---\nb`, "x.md")!.slot)
      .toBe("未知槽位");
    expect(parseFacetMeta(serializeFacetFrontmatter(meta("appearance")) + "\nTall.", "f.md")!.slot)
      .toBe("appearance");
  });

  it("writes nothing at all when unclassified — the absence is the state", () => {
    const bare = serializeFacetFrontmatter(meta());
    expect(bare).not.toContain("slot:");
    expect(parseFacetMeta(bare + "\nTall.", "f.md")!.slot).toBeNull();
  });

  it("changes nothing about what is injected, including an unresolvable slot", async () => {
    const target = "Aria 披上战甲，回想童年。";
    const pins = [`${ARIA}#secret.md`];
    const plain = await selectLore(target, makeIndex(), pins);

    // Same entity, same bodies — every facet classified, on disk as well as in
    // the scanned metadata, one of them into a slot nothing declares.
    const slots: Record<string, string> = {
      "outfit-armor.md": "outfit",
      "outfit-casual.md": "outfit",
      "backstory.md": "backstory",
      "secret.md": "某个未启用能力包的槽位",
      "voice.md": "voice",
    };
    const slotted = makeIndex();
    for (const f of slotted.characters[0].facets) f.slot = slots[f.file] ?? null;
    for (const [file, slot] of Object.entries(slots)) {
      const raw = files.get(`${ARIA}/${file}`)!;
      files.set(`${ARIA}/${file}`, raw.replace("---\nfacet:", `---\nslot: ${slot}\nfacet:`));
    }

    const withSlots = await selectLore(target, slotted, pins);
    expect(withSlots.text).toBe(plain.text);
    expect(withSlots.report).toEqual(plain.report);
  });
});

/**
 * 「这东西已经在上下文里了」的两种粒度：`coreDone`（整条的摘要+配图行+正文）
 * 和 `excludeFacets`（一段特征）。设计与理由：
 * docs/feature/roleplay/11-lore-binding-lld.md §4.2。
 *
 * 两者都**不**把条目从选择里拿掉——它照常命中、照常激活特征、照常进报告。
 * 这正是和 `excludeDirs` 的分界：后者说「别提这个条目」，前者说「它是谁已经
 * 说过了，接着往下补就行」。分不清这两件事，就只能在「主角正文重复一份」和
 * 「主角的特征永远进不来」之间二选一。
 */
describe("selectLore — 已在上下文（coreDone / excludeFacets）", () => {
  const BRAN = "/proj/.ai-writer/lore/characters/bran";

  it("coreDone：只补特征——摘要、配图行、正文全部不再发", async () => {
    const index = makeIndex();
    (index.characters![0] as { avatarPath: string | null }).avatarPath = `${ARIA}/avatar.png`;
    const { text, report } = await selectLore(
      "Aria drew her sword for battle.", index, [], undefined,
      { coreDone: new Set([ARIA]) },
    );
    expect(text).toContain("## Aria");
    expect(text).toContain("Silver plate armor."); // 特征照常进来
    expect(text).not.toContain("北境骑士团副团长"); // L0 摘要
    expect(text).not.toContain("avatar.png");      // L0.5 配图行
    expect(text).not.toContain("Aria is a bard."); // L1 正文
    const aria = report.entities.find((e) => e.name === "Aria")!;
    expect(aria.coreResident).toBe(true);
    expect(aria.layers.map((l) => l.kind)).not.toContain("summary");
    expect(aria.layers.map((l) => l.kind)).not.toContain("core");
    expect(aria.layers.map((l) => l.kind)).not.toContain("gallery");
  });

  it("coreDone：没有新东西可补的条目，一个字都不占", async () => {
    const { text, report } = await selectLore(
      "Bran hammered.", makeIndex(), [], undefined, { coreDone: new Set([BRAN]) },
    );
    expect(text).toBe("");
    // header 也不能计：二十个常驻条目光标题就能吃掉一整份预算。
    expect(report.usedChars).toBe(0);
    expect(report.entities.find((e) => e.name === "Bran")!.coreResident).toBe(true);
  });

  it("coreDone：`## 名字` 只在真的落了特征时计一次费", async () => {
    const { report } = await selectLore(
      "Aria 回想童年。", makeIndex(), [], undefined, { coreDone: new Set([ARIA]) },
    );
    // 命中的是 backstory（关键词「童年」）和 voice（mode: always）。
    const header = "## Aria".length + 1;
    const backstory = "### 背景故事\nOrphaned young.".length + 2;
    const voice = "### 语言习惯\nSpeaks tersely.".length + 2;
    expect(report.usedChars).toBe(header + backstory + voice);
  });

  it("excludeFacets：常驻的那一段被报告，而不是被重发", async () => {
    const { text, report } = await selectLore(
      "Aria 回想童年。", makeIndex(), [], undefined,
      { excludeFacets: new Set([`${ARIA}#backstory.md`]) },
    );
    expect(text).toContain("Aria is a bard."); // 条目本身照常
    expect(text).not.toContain("Orphaned young.");
    const aria = report.entities.find((e) => e.name === "Aria")!;
    expect(aria.droppedFacets).toContainEqual({
      file: "backstory.md", title: "背景故事", reason: "resident",
    });
  });

  it("deduplicates resident bodies while retrieving another member of the same group", async () => {
    const { text, report } = await selectLore(
      "Aria left the tavern for battle.", makeIndex(), [], undefined,
      { excludeFacets: new Set([`${ARIA}#outfit-armor.md`]) },
    );
    expect(text).not.toContain("Silver plate armor.");
    expect(text).toContain("Linen dress.");
    expect(report.entities.find((e) => e.name === "Aria")!.droppedFacets).toContainEqual({
      file: "outfit-armor.md", title: "战甲形象", reason: "resident",
    });
  });

  it("pin 压过 resident：作者明确钉住的那一段照发不误", async () => {
    const { text } = await selectLore(
      "A quiet morning.", makeIndex(), [`${ARIA}#outfit-armor.md`], undefined,
      { excludeFacets: new Set([`${ARIA}#outfit-armor.md`]) },
    );
    expect(text).toContain("Silver plate armor.");
  });

  it("不传这两个选项时，行为和从前完全一致", async () => {
    const before = await selectLore("Aria rode to battle.", makeIndex(), []);
    const after = await selectLore("Aria rode to battle.", makeIndex(), [], undefined, {});
    expect(after.text).toBe(before.text);
    expect(after.report).toEqual(before.report);
  });
});

describe("rankAutoMatches — 上限砍谁", () => {
  const m = (dirPath: string, ...terms: string[]) => ({ dirPath, terms });

  it("长命中词排在短命中词前面", () => {
    const out = rankAutoMatches([m("/a", "沈舟"), m("/b", "青铜罗盘")]);
    expect(out.map((x) => x.dirPath)).toEqual(["/b", "/a"]);
  });

  it("同长度时命中词多的在前", () => {
    const out = rankAutoMatches([m("/a", "铁鳞"), m("/b", "铁鳞", "鳞甲")]);
    expect(out.map((x) => x.dirPath)).toEqual(["/b", "/a"]);
  });

  it("完全打平时按 dirPath 定序，不依赖扫描顺序", () => {
    const forward = rankAutoMatches([m("/b", "甲"), m("/a", "乙")]);
    const reverse = rankAutoMatches([m("/a", "乙"), m("/b", "甲")]);
    expect(forward).toEqual(reverse);
    expect(forward.map((x) => x.dirPath)).toEqual(["/a", "/b"]);
  });

  it("不按出现次数加权：同一个名字写十遍还是一件事", () => {
    // terms 是「哪些词命中了」，不是「命中了几次」——这条测试守着这个契约。
    const out = rankAutoMatches([m("/a", "长长长长的名字"), m("/b", "短")]);
    expect(out[0].dirPath).toBe("/a");
  });
});

describe("selectLore — 自动匹配上限", () => {
  /** cap + extra 个都能命中「共同词」的条目，各自还有一个专名。 */
  function crowdedIndex(extra: number): LoreIndex {
    const all: LoreEntity[] = [];
    for (let i = 0; i < MAX_AUTO_LORE_ENTITIES + extra; i++) {
      const dir = `/proj/.ai-writer/lore/characters/e${String(i).padStart(2, "0")}`;
      files.set(`${dir}/index.md`, `body ${i}`);
      all.push(entity({ dirPath: dir, name: "共同词", aliases: [`专名${i}`] }));
    }
    return { characters: all };
  }

  it("命中超过上限时截断，并把砍掉的条数报出来", async () => {
    const { report } = await selectLore("共同词", crowdedIndex(5), []);
    expect(report.entities).toHaveLength(MAX_AUTO_LORE_ENTITIES);
    expect(report.autoCapped).toBe(5);
  });

  it("没砍过就不写这个字段", async () => {
    const { report } = await selectLore("Aria walked in.", makeIndex(), []);
    expect(report.autoCapped).toBeUndefined();
  });

  it("砍的是弱证据：靶子里点名的那条一定活下来", async () => {
    // 「专名29」比「共同词」长，所以哪怕它在分类里排最后也不该被砍掉——
    // 从前是遍历到第 20 条就 break，e29 连参与的机会都没有。
    const { report } = await selectLore("共同词 专名29", crowdedIndex(10), []);
    const names = report.entities.map((e) => e.dirPath);
    expect(names.some((d) => d.endsWith("e29"))).toBe(true);
    expect(report.entities).toHaveLength(MAX_AUTO_LORE_ENTITIES);
  });

  it("置顶不占自动匹配的名额", async () => {
    const index = crowdedIndex(0);
    const pinned = "/proj/.ai-writer/lore/characters/e00";
    const { report } = await selectLore("共同词", index, [pinned]);
    expect(report.entities).toHaveLength(MAX_AUTO_LORE_ENTITIES);
    expect(report.autoCapped).toBeUndefined();
    expect(report.entities.find((e) => e.dirPath === pinned)?.reason).toBe("pinned");
  });
});

describe("collectCiteTargets", () => {
  it("收集全部 [[lore:…]] 目标，去重、保序、剥掉显示文字", () => {
    expect(collectCiteTargets("她握着 [[lore:青铜罗盘|那只罗盘]]，又想起 [[lore:听潮阁]]。再提一次 [[lore:青铜罗盘]]。"))
      .toEqual(["青铜罗盘", "听潮阁"]);
  });

  it("与渲染器一致：body 里的单个 ] 合法，第一个 ]] 收口", () => {
    // lib/fs/markdown 的 inline rule 用 indexOf("]]") 找收口，所以 [[lore:route]7]]
    // 在正文里渲染成一个引用。两边扫描器不一致是看不见的——作者看到一个可点的
    // 链接，却怎么也想不通那条为什么从不随行。
    expect(collectCiteTargets("走到 [[lore:route]7]] 的尽头")).toEqual(["route]7"]);
  });

  it("不闭合的开括号和跨行的 body 都不算引用", () => {
    expect(collectCiteTargets("[[lore:未闭合")).toEqual([]);
    expect(collectCiteTargets("[[lore:跨\n行]]")).toEqual([]);
  });

  it("空目标不算引用", () => {
    expect(collectCiteTargets("[[lore:]] [[lore:  |标签]]")).toEqual([]);
  });
});

describe("selectLore — 引用扩展", () => {
  const COMPASS = "/proj/.ai-writer/lore/items/compass";
  const GUILD = "/proj/.ai-writer/lore/items/guild";

  /** Aria 引用青铜罗盘；青铜罗盘再引用听潮阁（用来验证只走一跳）。 */
  function refIndex(): LoreIndex {
    const index = makeIndex();
    index.items = [
      entity({ dirPath: COMPASS, category: "items", name: "青铜罗盘", summary: "潜入时辨认暗道的罗盘" }),
      entity({ dirPath: GUILD, category: "items", name: "听潮阁", summary: "铸造罗盘的门派" }),
    ];
    index.characters[0].refs = ["青铜罗盘"];
    index.items[0].refs = ["听潮阁"];
    files.set(COMPASS + "/index.md", "盘面刻着星图。");
    files.set(GUILD + "/index.md", "听潮阁在旧城的地下。");
    return index;
  }

  it("命中的条目所引用的条目跟着进来，但只给摘要", async () => {
    const { text, report } = await selectLore("Aria walked in.", refIndex(), []);
    expect(text).toContain("## 青铜罗盘");
    expect(text).toContain("潜入时辨认暗道的罗盘");
    // 正文不给——这是「提醒它存在」，不是「把它讲一遍」。
    expect(text).not.toContain("盘面刻着星图。");
    const compass = report.entities.find((e) => e.name === "青铜罗盘")!;
    expect(compass.reason).toBe("ref");
    expect(compass.refFrom).toBe("Aria");
    expect(compass.layers.map((l) => l.kind)).toEqual(["summary"]);
  });

  it("只走一跳：被引用条目自己的引用不再展开", async () => {
    const { text, report } = await selectLore("Aria walked in.", refIndex(), []);
    expect(text).not.toContain("听潮阁");
    expect(report.entities.some((e) => e.name === "听潮阁")).toBe(false);
  });

  it("引用带入的条目不激活任何特征，连 always 的也不", async () => {
    const index = refIndex();
    index.items[0].facets = [facet({ file: "voice.md", title: "器灵", mode: "always" })];
    files.set(COMPASS + "/voice.md", "---\nfacet: 器灵\n---\n罗盘会低声说话。");
    const { text } = await selectLore("Aria walked in.", index, []);
    expect(text).not.toContain("罗盘会低声说话。");
  });

  it("引用排在直接命中之后：预算不够时先牺牲引用", async () => {
    const index = refIndex();
    // 只装得下 Aria 的头/摘要/正文，装不下罗盘。
    const budget = "## Aria".length + 1 + "> 北境骑士团副团长".length + 1
      + "Aria is a bard.".length + 1 + "Speaks tersely.".length + 12;
    const { text, report } = await selectLore("Aria walked in.", index, [], budget);
    expect(text).toContain("Aria is a bard.");
    expect(text).not.toContain("潜入时辨认暗道的罗盘");
    // 仍然被选中、仍然出现在报告里——只是没贡献正文。
    expect(report.entities.find((e) => e.name === "青铜罗盘")?.layers).toEqual([]);
  });

  it("已经直接命中的条目不会被重复算成引用", async () => {
    const { report } = await selectLore("Aria and 青铜罗盘", refIndex(), []);
    const compass = report.entities.filter((e) => e.name === "青铜罗盘");
    expect(compass).toHaveLength(1);
    expect(compass[0].reason).toBe("auto");
  });

  it("取材范围挡得住引用，但挡不住置顶", async () => {
    const index = refIndex();
    index.characters[0].collections = ["卷一"];
    index.items[0].collections = ["卷二"];
    const fenced = await selectLore("Aria walked in.", index, [], undefined, { scope: ["卷一"] });
    expect(fenced.text).not.toContain("潜入时辨认暗道的罗盘");
    expect(fenced.report.refOutOfScope).toBe(1);
    // 围栏挡的是自动发现；作者亲手置顶的照进不误。
    const pinned = await selectLore("Aria walked in.", index, [COMPASS], undefined, { scope: ["卷一"] });
    expect(pinned.text).toContain("潜入时辨认暗道的罗盘");
    expect(pinned.report.entities.find((e) => e.name === "青铜罗盘")?.reason).toBe("pinned");
  });

  it("已在上下文里的条目不重复带入，也不记成丢弃", async () => {
    const { report } = await selectLore("Aria walked in.", refIndex(), [], undefined, {
      excludeDirs: new Set([COMPASS]),
    });
    expect(report.entities.some((e) => e.name === "青铜罗盘")).toBe(false);
    expect(report.refCapped).toBeUndefined();
    expect(report.refOutOfScope).toBeUndefined();
  });

  it("单条的引用数有上限，超出的条数报出来", async () => {
    const index = makeIndex();
    index.items = [];
    const targets: string[] = [];
    for (let i = 0; i < MAX_REFS_PER_ENTITY + 3; i++) {
      const dir = "/proj/.ai-writer/lore/items/i" + i;
      index.items.push(entity({ dirPath: dir, category: "items", name: "道具" + i, summary: "s" + i }));
      files.set(dir + "/index.md", "body");
      targets.push("道具" + i);
    }
    index.characters[0].refs = targets;
    const { report } = await selectLore("Aria walked in.", index, []);
    expect(report.entities.filter((e) => e.reason === "ref")).toHaveLength(MAX_REFS_PER_ENTITY);
    expect(report.refCapped).toBe(3);
  });

  it("解析不出来的引用目标静默跳过，不占名额", async () => {
    const index = refIndex();
    index.characters[0].refs = ["打错的名字", "青铜罗盘"];
    const { report } = await selectLore("Aria walked in.", index, []);
    expect(report.entities.some((e) => e.name === "青铜罗盘")).toBe(true);
    expect(report.refCapped).toBeUndefined();
  });

  it("没有引用的知识库行为与从前完全一致", async () => {
    const before = await selectLore("Aria rode to battle.", makeIndex(), []);
    const index = makeIndex();
    index.characters[0].refs = [];
    const after = await selectLore("Aria rode to battle.", index, []);
    expect(after.text).toBe(before.text);
    expect(after.report).toEqual(before.report);
  });
});

describe("selectLore — 隐藏信息 (hidden facets)", () => {
  beforeEach(() => {
    files.clear();
  });

  function hiddenIndex(): LoreIndex {
    const BOB = "/proj/.ai-writer/lore/characters/bob";
    files.set(`${ARIA}/index.md`, "Aria summary prose.");
    files.set(`${ARIA}/public.md`, "Surface identity: roaming painter.");
    files.set(`${ARIA}/secret.md`, "Secret: disguised princess fleeing the capital.");
    files.set(`${BOB}/index.md`, "Bob summary prose.");
    files.set(`${BOB}/bob-secret.md`, "Bob secret: working for the crown.");
    return {
      characters: [
        entity({
          dirPath: ARIA,
          name: "Aria",
          summary: "Roaming painter",
          facets: [
            facet({ file: "public.md", title: "Surface", mode: "always", charCount: 33 }),
            facet({
              file: "secret.md",
              title: "True Gender",
              mode: "always",
              charCount: 44,
              hidden: true,
              hiddenNote: "Only old steward knows",
            }),
          ],
        }),
        entity({
          dirPath: BOB,
          name: "Bob",
          summary: "Steward",
          facets: [
            facet({
              file: "bob-secret.md",
              title: "Allegiance",
              mode: "always",
              charCount: 34,
              hidden: true,
              hiddenNote: "Never speak first",
            }),
          ],
        }),
      ],
    };
  }

  it("写作 / 旁白模式下隐藏特征带 [隐藏信息] 与保密条件正常注入", async () => {
    const { text, report } = await selectLore("Aria met the guard.", hiddenIndex(), []);
    expect(text).toContain("True Gender [");
    expect(text).toContain("Only old steward knows");
    expect(text).toContain("Secret: disguised princess fleeing the capital.");
    const ariaRep = report.entities.find((e) => e.name === "Aria");
    expect(ariaRep?.layers.find((f) => f.file === "secret.md")?.hidden).toBe(true);
  });

  it("扮演角色模式下，他人隐藏信息结构性隔离进 droppedFacets(reason: 'hidden')，自己与知情人放行", async () => {
    const BOB = "/proj/.ai-writer/lore/characters/bob";
    const bobAsReader = {
      primaryDirPath: BOB,
      allowedFacets: new Set<string>(),
    };

    // Bob mentions Aria without confidant binding -> Aria's hidden facet is dropped cleanly
    const isolated = await selectLore("Aria met Bob.", hiddenIndex(), [], undefined, {
      hiddenAccess: bobAsReader,
    });
    expect(isolated.text).toContain("Surface identity: roaming painter.");
    expect(isolated.text).not.toContain("disguised princess");
    expect(isolated.text).not.toContain("Only old steward knows");
    const ariaRep = isolated.report.entities.find((e) => e.name === "Aria");
    expect(ariaRep?.droppedFacets).toContainEqual(
      expect.objectContaining({ file: "secret.md", reason: "hidden" }),
    );
    // Bob sees his own hidden facet
    expect(isolated.text).toContain("Bob secret: working for the crown.");

    // Grant confidant access to Aria's secret
    const withConfidant = await selectLore("Aria met Bob.", hiddenIndex(), [], undefined, {
      hiddenAccess: {
        primaryDirPath: BOB,
        allowedFacets: new Set([`${ARIA}#secret.md`]),
      },
    });
    expect(withConfidant.text).toContain("Secret: disguised princess fleeing the capital.");
  });
});
