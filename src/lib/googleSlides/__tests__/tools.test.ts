import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDbLike } from "../bindings";
import type { GoogleSlidesCreateProposal, GoogleSlidesEditProposal, ToolContext } from "../../agent/registry";

const h = vi.hoisted(() => ({
  enabled: true,
  authorized: true,
  bindings: [] as any[],
  creations: new Map<string, any>(),
  getPresentation: vi.fn(),
}));

vi.mock("../../project", () => ({
  getDb: async (): Promise<ProjectDbLike> => ({
    execute: async () => {},
    select: async <T>(sql: string, args: unknown[] = []): Promise<T> => {
      if (sql.includes("FROM google_slides_bindings WHERE relative_path")) {
        const match = h.bindings.find((b) => b.relative_path === args[0]);
        return (match ? [match] : []) as unknown as T;
      }
      if (sql.includes("FROM google_slides_bindings")) {
        return h.bindings as unknown as T;
      }
      if (sql.includes("FROM google_slides_creations")) {
        const c = h.creations.get(String(args[0]));
        return (c ? [c] : []) as unknown as T;
      }
      return [] as unknown as T;
    },
  }),
}));

vi.mock("../index", async (orig) => {
  const actual = await orig<typeof import("../index")>();
  return {
    ...actual,
    isGoogleSlidesEnabled: () => h.enabled,
    isGoogleSlidesAuthorized: () => h.authorized,
    getPresentation: h.getPresentation,
  };
});

import {
  googleSlidesCreateTool,
  googleSlidesEditTool,
  googleSlidesReadTool,
} from "../../agent/googleSlidesTools";

const BASE_CTX: ToolContext = {
  projectPath: "/proj",
  loreIndex: {},
  multimodal: false,
};

beforeEach(() => {
  h.enabled = true;
  h.authorized = true;
  h.bindings = [];
  h.creations.clear();
  h.getPresentation.mockReset();
});

describe("Google Slides agent tools", () => {
  it("lists project bindings cleanly when google_slides_read is called without target", async () => {
    h.bindings = [
      {
        relative_path: "slides/demo.pptx",
        drive_file_id: "drive-1",
        edit_url: "https://docs.google.com/presentation/d/drive-1/edit",
        account_id: "a1",
        account_email: "a@example.com",
        local_sha256: "abc",
        remote_title: "Demo",
        created_at: 1,
        updated_at: 1,
      },
    ];
    const res = await googleSlidesReadTool("c1", {}, BASE_CTX);
    expect(res.content).toContain("slides/demo.pptx");
    expect(res.content).toContain("drive-1");
  });

  it("returns clear rejection without creating when author rejects google_slides_create", async () => {
    const requestApproval = vi.fn(async (proposal) => {
      expect(proposal.kind).toBe("googleSlidesCreate");
      const p = proposal as GoogleSlidesCreateProposal;
      expect(p.sources).toEqual(["notes/brief.md"]);
      expect(p.slides).toHaveLength(3);
      return { approved: false as const, reason: "Adjust outline first" };
    });

    const res = await googleSlidesCreateTool(
      "c2",
      {
        title: "Q4 Review",
        theme: "midnight",
        sources: ["notes/brief.md"],
        slides: [
          { title: "Cover", layout: "title" },
          { title: "Metrics", layout: "metrics", items: [{ value: "42%", heading: "Growth" }], notes: "Highlight QoQ" },
          { title: "Next", layout: "table", table: { headers: ["Owner", "Eta"], rows: [["Alice", "May"]] } },
        ],
        reason: "Create 3-slide presentation",
      },
      { ...BASE_CTX, requestApproval },
    );

    expect(requestApproval).toHaveBeenCalledTimes(1);
    const passed = requestApproval.mock.calls[0][0] as GoogleSlidesCreateProposal;
    expect(passed.theme).toBe("midnight");
    expect(passed.slides[1].items).toEqual([{ value: "42%", heading: "Growth" }]);
    expect(passed.slides[1].notes).toBe("Highlight QoQ");
    expect(passed.slides[2].table).toEqual({ headers: ["Owner", "Eta"], rows: [["Alice", "May"]] });
    expect(res.content).toContain("REJECTED");
    expect(res.content).toContain("Adjust outline first");
  });

  it("re-reads live presentation and raises updated confirmation card on revision conflict", async () => {
    h.getPresentation
      .mockResolvedValueOnce({
        presentationId: "pres-9",
        title: "Deck",
        revisionId: "rev-1",
        editUrl: "https://docs.google.com/presentation/d/pres-9/edit",
        slides: [
          {
            slideNumber: 1,
            objectId: "s1",
            elements: [{ objectId: "el-1", kind: "title", text: "Intro" }],
            speakerNotes: "",
          },
          {
            slideNumber: 2,
            objectId: "s2",
            elements: [{ objectId: "el-2", kind: "title", text: "Old Slide 2" }],
            speakerNotes: "",
          },
        ],
      })
      .mockResolvedValueOnce({
        presentationId: "pres-9",
        title: "Deck",
        revisionId: "rev-2-browser",
        editUrl: "https://docs.google.com/presentation/d/pres-9/edit",
        slides: [
          {
            slideNumber: 1,
            objectId: "s1",
            elements: [{ objectId: "el-1", kind: "title", text: "Intro" }],
            speakerNotes: "",
          },
          {
            slideNumber: 2,
            objectId: "s2",
            elements: [{ objectId: "el-2", kind: "title", text: "Browser Edited Slide 2" }],
            speakerNotes: "",
          },
        ],
      });

    const seenProposals: GoogleSlidesEditProposal[] = [];
    const requestApproval = vi
      .fn()
      .mockImplementationOnce(async (proposal) => {
        seenProposals.push(proposal as GoogleSlidesEditProposal);
        return {
          approved: false as const,
          reason: "apply failed: Error: GOOGLE_SLIDES_REVISION_CONFLICT: mismatch",
        };
      })
      .mockImplementationOnce(async (proposal) => {
        seenProposals.push(proposal as GoogleSlidesEditProposal);
        return {
          approved: true as const,
          backupPath: 'Updated Google Slides "Deck".\nedit_url: https://docs.google.com/presentation/d/pres-9/edit',
        };
      });

    const res = await googleSlidesEditTool(
      "c3",
      {
        presentation_id: "pres-9",
        edits: [{ slide_number: 2, element_id: "el-2", new_text: "下一步计划" }],
        reason: "Update slide 2 title",
      },
      { ...BASE_CTX, requestApproval },
    );

    expect(seenProposals).toHaveLength(2);
    expect(seenProposals[0].revisionId).toBe("rev-1");
    expect(seenProposals[0].edits[0].originalText).toBe("Old Slide 2");
    expect(seenProposals[0].conflictNotice).toBeUndefined();

    expect(seenProposals[1].revisionId).toBe("rev-2-browser");
    expect(seenProposals[1].edits[0].originalText).toBe("Browser Edited Slide 2");
    expect(seenProposals[1].conflictNotice).toBeTruthy();

    expect(res.content).toContain("https://docs.google.com/presentation/d/pres-9/edit");
  });

  it("rejects duplicate element_id edits targeting the same shape in one call", async () => {
    h.getPresentation.mockResolvedValueOnce({
      presentationId: "pres-dup",
      title: "Deck",
      revisionId: "rev-1",
      editUrl: "https://docs.google.com/presentation/d/pres-dup/edit",
      slides: [
        {
          slideNumber: 1,
          objectId: "s1",
          elements: [{ objectId: "el-1", kind: "title", text: "Old" }],
          speakerNotes: "",
        },
      ],
    });
    const requestApproval = vi.fn();
    const res = await googleSlidesEditTool(
      "c-dup",
      {
        presentation_id: "pres-dup",
        edits: [
          { slide_number: 1, element_id: "el-1", new_text: "A" },
          { slide_number: 1, element_id: "el-1", new_text: "B" },
        ],
        reason: "Update",
      },
      { ...BASE_CTX, requestApproval },
    );
    expect(res.content).toContain("duplicate edit target");
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("returns a clean error without touching SQLite when no project is open", async () => {
    const noProjectCtx = { ...BASE_CTX, projectPath: "" };
    const readRes = await googleSlidesReadTool("c-np1", {}, noProjectCtx);
    expect(readRes.content).toContain("open a project");

    const createRes = await googleSlidesCreateTool(
      "c-np2",
      { title: "T", slides: [{ title: "S1" }], reason: "R" },
      { ...noProjectCtx, requestApproval: vi.fn() },
    );
    expect(createRes.content).toContain("open a project");

    const editRes = await googleSlidesEditTool(
      "c-np3",
      { presentation_id: "p1", edits: [{ slide_number: 1, element_id: "e1", new_text: "X" }], reason: "R" },
      { ...noProjectCtx, requestApproval: vi.fn() },
    );
    expect(editRes.content).toContain("open a project");
  });
});
