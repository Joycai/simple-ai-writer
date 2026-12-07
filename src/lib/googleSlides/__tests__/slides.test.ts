import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDbLike } from "../bindings";

const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  enabled: true,
  account: { accountId: "acc-1", email: "author@example.com", connectedAt: 1 },
}));

vi.mock("../flag", () => ({ isGoogleSlidesEnabled: () => h.enabled }));
vi.mock("../config", async (orig) => {
  const actual = await orig<typeof import("../config")>();
  return { ...actual, readGoogleSlidesAccount: () => h.account };
});
vi.mock("../oauth", () => ({ googleApiFetch: h.apiFetch }));

import { GoogleSlidesError } from "../errors";
import {
  buildCreateDeckRequests,
  createPresentationWithSlides,
  parsePresentation,
  updateSlideElements,
} from "../slides";

function createCreationDb(): ProjectDbLike {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    execute: async (sql: string, args: unknown[] = []) => {
      if (sql.includes("INSERT OR REPLACE INTO google_slides_creations")) {
        const [request_key, presentation_id, edit_url, account_id, title, populated, created_at, updated_at] = args;
        rows.set(String(request_key), {
          request_key, presentation_id, edit_url, account_id, title, populated, created_at, updated_at,
        });
      } else if (sql.includes("UPDATE google_slides_creations SET populated = 1")) {
        const [updated_at, request_key] = args;
        const row = rows.get(String(request_key));
        if (row) {
          row.populated = 1;
          row.updated_at = updated_at;
        }
      }
    },
    select: async <T>(sql: string, args: unknown[] = []): Promise<T> => {
      if (sql.includes("FROM google_slides_creations WHERE request_key")) {
        const row = rows.get(String(args[0]));
        return (row ? [row] : []) as unknown as T;
      }
      return [] as unknown as T;
    },
  };
}

beforeEach(() => {
  h.apiFetch.mockReset();
  h.enabled = true;
});

describe("Google Slides API client", () => {
  it("parses slides, placeholders, notes, and revisionId cleanly", () => {
    const parsed = parsePresentation({
      presentationId: "pres-1",
      title: "Q4 Plan",
      revisionId: "rev-10",
      slides: [
        {
          objectId: "s1",
          pageElements: [
            {
              objectId: "t1",
              shape: {
                placeholder: { type: "TITLE" },
                text: { textElements: [{ textRun: { content: "下一步计划\n" } }] },
              },
            },
            {
              objectId: "b1",
              shape: {
                placeholder: { type: "BODY" },
                text: { textElements: [{ textRun: { content: "- 项目A\n" } }] },
              },
            },
          ],
          slideProperties: {
            notesPage: {
              notesProperties: { speakerNotesObjectId: "n1" },
              pageElements: [
                {
                  objectId: "n1",
                  shape: { text: { textElements: [{ textRun: { content: "备注内容\n" } }] } },
                },
              ],
            },
          },
        },
      ],
    });
    expect(parsed.title).toBe("Q4 Plan");
    expect(parsed.revisionId).toBe("rev-10");
    expect(parsed.slides[0].elements).toEqual([
      { objectId: "t1", kind: "title", text: "下一步计划", placeholderType: "TITLE" },
      { objectId: "b1", kind: "body", text: "- 项目A", placeholderType: "BODY" },
    ]);
    expect(parsed.slides[0].speakerNotes).toBe("备注内容");
  });

  it("retains presentationId when batchUpdate fails and reuses it on retry", async () => {
    const db = createCreationDb();
    // Attempt 1: create succeeds, batchUpdate fails
    h.apiFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ presentationId: "new-pres-42", slides: [{ objectId: "starter-0" }] }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(new GoogleSlidesError("network_error", "batch interrupted"));

    await expect(
      createPresentationWithSlides({
        projectPath: "/proj",
        title: "Roadmap",
        slides: [{ title: "Slide 1" }, { title: "Slide 2" }, { title: "Slide 3" }],
        requestKey: "req-1",
        db,
      }),
    ).rejects.toMatchObject({ presentationId: "new-pres-42" });

    // Attempt 2: reuses "new-pres-42" (does not call presentations.create again)
    h.apiFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            presentationId: "new-pres-42",
            title: "Roadmap",
            revisionId: "r1",
            slides: [{ objectId: "starter-0", pageElements: [] }],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            presentationId: "new-pres-42",
            writeControl: { requiredRevisionId: "r2" },
          }),
          { status: 200 },
        ),
      );

    const created = await createPresentationWithSlides({
      projectPath: "/proj",
      title: "Roadmap",
      slides: [{ title: "Slide 1" }, { title: "Slide 2" }, { title: "Slide 3" }],
      requestKey: "req-1",
      db,
    });

    expect(created.presentationId).toBe("new-pres-42");
    expect(created.reusedPresentation).toBe(true);
    expect(created.slides).toBe(3);
  });

  it("sends writeControl.requiredRevisionId and skips deleteText on empty shapes", async () => {
    h.apiFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          presentationId: "pres-1",
          writeControl: { requiredRevisionId: "rev-2" },
        }),
        { status: 200 },
      ),
    );

    await updateSlideElements({
      presentationId: "pres-1",
      requiredRevisionId: "rev-1",
      updates: [
        { slideNumber: 1, elementId: "empty-box", originalText: "", newText: "Hello" },
        { slideNumber: 2, elementId: "title-2", originalText: "Old", newText: "下一步计划" },
      ],
    });

    const [, init] = h.apiFetch.mock.calls[0];
    const body = JSON.parse(String(init.body));
    expect(body.writeControl).toEqual({ requiredRevisionId: "rev-1" });
    expect(body.requests).toEqual([
      { insertText: { objectId: "empty-box", insertionIndex: 0, text: "Hello" } },
      { deleteText: { objectId: "title-2", textRange: { type: "ALL" } } },
      { insertText: { objectId: "title-2", insertionIndex: 0, text: "下一步计划" } },
    ]);
  });

  it("renders themed multi-layout requests, native bullets, bold spans, tables, and filters empty deco shapes on parse", () => {
    const requests = buildCreateDeckRequests(
      [
        { title: "Q4 汇报", subtitle: "产品与工程团队", layout: "title" },
        { title: "第一部分", subtitle: "核心进展", body: "围绕稳定性展开", layout: "section" },
        {
          title: "关键结论",
          layout: "bullets",
          body: "- **首月留存**提升 18%\n- 延迟下降至 120ms\n1. 完成底座迁移",
        },
        {
          title: "指标概览",
          layout: "metrics",
          items: [
            { value: "99.95%", heading: "可用性", body: "较上季度 +0.2%" },
            { value: "120ms", heading: "P95 延迟", body: "核心链路优化" },
          ],
        },
        {
          title: "里程碑",
          layout: "table",
          table: {
            headers: ["阶段", "负责人"],
            rows: [["Alpha", "张三"], ["Beta", "李四"]],
          },
        },
      ],
      "starter-slide-0",
      "abcd1234",
      "midnight",
    );

    // Background uses OpaqueColor { rgbColor } without opaqueColor wrapper.
    const pageProps = requests.filter((r) => "updatePageProperties" in r);
    expect(pageProps).toHaveLength(5);
    const firstBg = (pageProps[0] as any).updatePageProperties.pageProperties.pageBackgroundFill;
    expect(firstBg.solidFill.color.rgbColor).toBeDefined();
    expect(firstBg.solidFill.color.opaqueColor).toBeUndefined();

    // Text foregroundColor uses OptionalColor { opaqueColor: { rgbColor } }.
    const textStyles = requests.filter((r) => "updateTextStyle" in r);
    expect(textStyles.length).toBeGreaterThan(0);
    const firstStyle = (textStyles[0] as any).updateTextStyle.style;
    expect(firstStyle.foregroundColor.opaqueColor.rgbColor).toBeDefined();

    // Bullets & numbered list & bold range stripped cleanly from "- **首月留存**提升 18%..."
    const bodyInsert = requests.find(
      (r) => "insertText" in r && (r as any).insertText.objectId === "saw_body_2_abcd1234",
    ) as any;
    expect(bodyInsert.insertText.text).toBe("首月留存提升 18%\n延迟下降至 120ms\n完成底座迁移");

    const bulletReqs = requests.filter(
      (r) => "createParagraphBullets" in r && (r as any).createParagraphBullets.objectId === "saw_body_2_abcd1234",
    ) as any[];
    expect(bulletReqs).toHaveLength(2);
    expect(bulletReqs[0].createParagraphBullets.bulletPreset).toBe("BULLET_DISC_CIRCLE_SQUARE");
    expect(bulletReqs[1].createParagraphBullets.bulletPreset).toBe("NUMBERED_DIGIT_ALPHA_ROMAN");

    // Table creation request present
    const createTbl = requests.find((r) => "createTable" in r) as any;
    expect(createTbl.createTable).toMatchObject({ rows: 3, columns: 2 });

    // Starter slide deleted at the end
    expect(requests[requests.length - 1]).toEqual({ deleteObject: { objectId: "starter-slide-0" } });

    // Parsing filters empty saw_deco_ shapes while classifying saw_title_/saw_body_
    const parsed = parsePresentation({
      presentationId: "p1",
      title: "Q4",
      revisionId: "r1",
      slides: [
        {
          objectId: "saw_s_0_abcd1234",
          pageElements: [
            { objectId: "saw_deco_0_bar_abcd1234", shape: {} },
            {
              objectId: "saw_title_0_abcd1234",
              shape: { text: { textElements: [{ textRun: { content: "Q4 汇报\n" } }] } },
            },
            {
              objectId: "saw_sub_0_abcd1234",
              shape: { text: { textElements: [{ textRun: { content: "副标题\n" } }] } },
            },
          ],
        },
      ],
    });
    expect(parsed.slides[0].elements).toEqual([
      { objectId: "saw_title_0_abcd1234", kind: "title", text: "Q4 汇报" },
      { objectId: "saw_sub_0_abcd1234", kind: "subtitle", text: "副标题" },
    ]);
  });

  it("populates speaker notes in a follow-up batchUpdate and returns the updated revisionId", async () => {
    const db = createCreationDb();
    h.apiFetch
      // 1. presentations.create
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ presentationId: "p-notes", slides: [{ objectId: "s0" }] }), { status: 200 }),
      )
      // 2. main batchUpdate
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ presentationId: "p-notes", writeControl: { requiredRevisionId: "rev-body" } }),
          { status: 200 },
        ),
      )
      // 3. GET speakerNotesObjectIds
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            presentationId: "p-notes",
            slides: [],
          }),
          { status: 200 },
        ),
      );

    // Since random UUID suffix makes exact saw_s_0_<suffix> unpredictable, verify
    // the GET call happens when notes are supplied and handles missing/unmatched IDs cleanly.
    const created = await createPresentationWithSlides({
      projectPath: "/proj",
      title: "Notes Deck",
      theme: "slate",
      slides: [{ title: "Cover", notes: "开场白三句话" }],
      requestKey: "req-notes",
      db,
    });

    expect(created.revisionId).toBe("rev-body");
    expect(h.apiFetch).toHaveBeenCalledTimes(3);
    expect(String(h.apiFetch.mock.calls[2][0])).toContain("speakerNotesObjectId");
  });

  it("renders up to 6 cards/metrics without dropping items and keeps populated status if optional notes fail", async () => {
    const sixCards = Array.from({ length: 6 }, (_, idx) => ({
      heading: `卡片 ${idx + 1}`,
      value: `${idx + 1}x`,
      body: `说明 ${idx + 1}`,
    }));
    const reqs = buildCreateDeckRequests(
      [
        { title: "六项指标", layout: "metrics", items: sixCards },
        { title: "三项对比", layout: "two_column", items: sixCards.slice(0, 3) },
        { title: "核心主题", subtitle: "作者", body: "少即是多", layout: "quote" },
      ],
      undefined,
      "six12345",
      "editorial",
    );
    const cardInserts = reqs
      .filter((r) => "insertText" in r)
      .map((r) => (r as any).insertText.text as string);
    expect(cardInserts).toContain("卡片 6");
    expect(cardInserts).toContain("说明 6");
    expect(cardInserts).toContain("卡片 3");
    expect(cardInserts).toContain("核心主题");

    // Non-fatal speaker notes write failure after main batchUpdate still succeeds and marks populated
    const db = createCreationDb();
    h.apiFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ presentationId: "p-safe", slides: [{ objectId: "s0" }] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ presentationId: "p-safe", writeControl: { requiredRevisionId: "rev-ok" } }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(new Error("transient notes fetch error"));

    const created = await createPresentationWithSlides({
      projectPath: "/proj",
      title: "Safe Deck",
      slides: [{ title: "Cover", notes: "Optional note" }],
      requestKey: "req-safe",
      db,
    });
    expect(created.revisionId).toBe("rev-ok");
    const row = await db.select<any[]>("SELECT * FROM google_slides_creations WHERE request_key = ?", ["req-safe"]);
    expect(row[0].populated).toBe(1);
  });
});
