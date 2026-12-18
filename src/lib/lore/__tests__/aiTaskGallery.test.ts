import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../image/normalize", () => ({
  imageForModel: vi.fn(),
}));

import { MAX_REQUEST_IMAGE_CHARS } from "../../ai/imagePart";
import { MAX_IMAGE_BYTES } from "../../fs/images";
import { imageForModel } from "../../image/normalize";
import {
  buildUserContent,
  collectEntityImagesForModel,
  entityGalleryListing,
  type AttachedImage,
} from "../aiTask";
import type { LoreEntity } from "../model";

const mockedImageForModel = vi.mocked(imageForModel);

function makeEntity(overrides: Partial<LoreEntity> = {}): LoreEntity {
  return {
    id: "hero",
    category: "characters",
    dirPath: "/p/.ai-writer/lore/characters/hero",
    name: "天宫恋",
    aliases: [],
    summary: "变身角色",
    collections: [],
    avatarPath: null,
    mdFiles: ["index.md"],
    images: [],
    facets: [],
    ...overrides,
  };
}

describe("entity gallery helpers for lore AI tasks", () => {
  beforeEach(() => {
    mockedImageForModel.mockReset();
  });

  it("entityGalleryListing formats avatar and gallery images and deduplicates identical avatar path", () => {
    expect(entityGalleryListing(makeEntity())).toBe("");

    const listing = entityGalleryListing(
      makeEntity({
        avatarPath: "/p/.ai-writer/lore/characters/hero/avatar.png",
        images: [
          {
            file: "avatar.png",
            slot: "portrait",
            desc: "日常校服立绘",
            absPath: "/p/.ai-writer/lore/characters/hero/avatar.png",
          },
          {
            file: "battle.png",
            slot: "costume",
            desc: "变身后的蓝白战装",
            absPath: "/p/.ai-writer/lore/characters/hero/battle.png",
          },
        ],
      }),
    );
    expect(listing).toBe(
      [
        "ENTITY IMAGES:",
        "- avatar.png [slot: portrait]: 日常校服立绘",
        "- battle.png [slot: costume]: 变身后的蓝白战装",
      ].join("\n"),
    );

    const separateAvatar = entityGalleryListing(
      makeEntity({
        avatarPath: "/p/.ai-writer/lore/characters/hero/head.png",
        images: [
          {
            file: "battle.png",
            slot: null,
            desc: "",
            absPath: "/p/.ai-writer/lore/characters/hero/battle.png",
          },
        ],
      }),
    );
    expect(separateAvatar).toBe(
      [
        "ENTITY IMAGES:",
        "- head.png (avatar)",
        "- battle.png",
      ].join("\n"),
    );
  });

  it("collectEntityImagesForModel returns empty when model is text-only", async () => {
    const res = await collectEntityImagesForModel(
      makeEntity({
        avatarPath: "/p/avatar.png",
        images: [{ file: "costume.png", desc: "战装", slot: null, absPath: "/p/costume.png" }],
      }),
      false,
    );
    expect(res).toEqual({ images: [], skipped: 0 });
    expect(mockedImageForModel).not.toHaveBeenCalled();
  });

  it("collectEntityImagesForModel loads gallery + distinct avatar, deduplicates existing attachments, and skips oversized/unreadable files", async () => {
    mockedImageForModel.mockImplementation(async (absPath: string) => {
      if (absPath.endsWith("oversized.png")) {
        return { dataUrl: "data:image/png;base64,BIG", bytes: new Uint8Array(MAX_IMAGE_BYTES + 1), mime: "image/png", ext: "png" };
      }
      if (absPath.endsWith("missing.png")) {
        throw new Error("ENOENT");
      }
      return { dataUrl: `data:image/png;base64,${absPath}`, bytes: new Uint8Array([1, 2, 3]), mime: "image/png", ext: "png" };
    });

    const attached: AttachedImage[] = [
      {
        kind: "image",
        file: { name: "already.png", path: "/p/already.png", kind: "image" },
        dataUrl: "data:image/png;base64,EXISTING",
      },
    ];

    const entity = makeEntity({
      avatarPath: "/p/avatar.png",
      images: [
        { file: "already.png", desc: "已附带", slot: null, absPath: "/p/already.png" },
        { file: "costume.png", desc: "战装", slot: null, absPath: "/p/costume.png" },
        { file: "oversized.png", desc: "过大", slot: null, absPath: "/p/oversized.png" },
        { file: "missing.png", desc: "丢失", slot: null, absPath: "/p/missing.png" },
      ],
    });

    const res = await collectEntityImagesForModel(entity, true, {
      projectPath: "/p",
      existingImages: attached,
    });
    expect(res.images).toEqual([
      { file: "costume.png", dataUrl: "data:image/png;base64,/p/costume.png" },
      { file: "avatar.png", dataUrl: "data:image/png;base64,/p/avatar.png" },
    ]);
    expect(res.skipped).toBe(2);
  });

  it("collectEntityImagesForModel enforces maxImages cap and total request budget", async () => {
    const bigUrl = "x".repeat(Math.floor(MAX_REQUEST_IMAGE_CHARS * 0.6));
    mockedImageForModel.mockImplementation(async (absPath: string) => ({
      dataUrl: `${bigUrl}:${absPath}`,
      bytes: new Uint8Array([1]),
      mime: "image/png",
      ext: "png",
    }));

    const entity = makeEntity({
      images: [
        { file: "1.png", desc: "", slot: null, absPath: "/p/1.png" },
        { file: "2.png", desc: "", slot: null, absPath: "/p/2.png" },
        { file: "3.png", desc: "", slot: null, absPath: "/p/3.png" },
      ],
    });

    const res = await collectEntityImagesForModel(entity, true, { maxImages: 2 });
    expect(res.images).toHaveLength(1);
    expect(res.images[0].file).toBe("1.png");
    expect(res.skipped).toBe(2);

    const content = buildUserContent("查看配图", res.images);
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(2);
  });
});
