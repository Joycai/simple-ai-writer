import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../../../i18n";
import type { RoleplayAgent } from "../../../lib/roleplay/model";
import { defaultSceneInteraction, emptySharedKnowledge, type StoryScene } from "../../../lib/roleplay/story/model";
import { useComposerStore } from "../../../stores/composerStore";
import { useStoryRoleplayStore } from "../../../stores/storyRoleplayStore";
import { RoleplayChat } from "../RoleplayChat";
import { StoryTheaterPanel } from "../story/StoryTheaterPanel";
import styles from "../story/StoryComposer.module.css";

// Zustand SSR reads getInitialState(). Scope synthetic data to one synchronous
// render and restore the snapshot even if rendering fails. No effects or IPC.
function renderWithState<T extends object>(snapshot: T, fixture: Partial<T>, render: () => string) {
  const previous = { ...snapshot };
  try {
    Object.assign(snapshot, fixture);
    return render();
  } finally {
    Object.assign(snapshot, previous);
  }
}

describe("Theater rendering", () => {
  it("selects the draft for the displayed character", () => {
    const render = (id: string) => {
      const agent: RoleplayAgent = {
        id, kind: "character", name: id, primaryDirPath: null, boundPaths: [], modelId: null,
        areaId: null, authorPersona: null, createdAt: 1, updatedAt: 1, turnCount: 0, contextHash: null,
      };
      return renderWithState(useComposerStore.getInitialState(), {
        roleplay: { a: { draft: "draft A", refs: [] }, b: { draft: "draft B", refs: [] } },
      }, () => renderToStaticMarkup(createElement(RoleplayChat, { agent, onEdit: () => {} })));
    };
    expect(render("a")).toMatch(/<textarea[^>]*>draft A<\/textarea>/);
    expect(render("b")).toMatch(/<textarea[^>]*>draft B<\/textarea>/);
  });

  it.each([
    ["draft", false], ["active", false], ["settled", true], ["discarded", true],
  ] as const)("renders the %s scene with the correct input permissions", (status, disabled) => {
    const scene: StoryScene = {
      id: "scene", title: "Scene title", timelineNodeId: "node", premise: "", goal: "",
      status, castIds: [], interaction: defaultSceneInteraction(), createdAt: 1, updatedAt: 1,
    };
    const projectPath = "/test";
    const html = renderWithState(useStoryRoleplayStore.getInitialState(), {
      loaded: true, projectPath, activeSceneId: scene.id,
      storiesIndex: { order: ["story"], activeStoryId: "story" },
      activeStory: {
        meta: {
          id: "story", title: "Story title", sharedKnowledge: emptySharedKnowledge(),
          cursorNodeId: "node", activeSceneId: scene.id, createdAt: 1, updatedAt: 1,
        },
        cast: [],
      },
      activeTimeline: {
        nodes: [{ id: "node", label: "Node", summary: "", status: "active" }], scenes: [scene],
      },
    }, () => renderToStaticMarkup(createElement(StoryTheaterPanel, { projectPath })));
    expect(html).toContain(scene.title);
    const input = html.match(/<textarea[^>]*>/g)?.find((tag) => tag.includes(styles.textarea));
    expect(input).toBeDefined();
    expect(input?.includes(" disabled=")).toBe(disabled);
  });
});

// appStore applies the window theme to the DOM at module load.
vi.mock("../../../stores/appStore", () => ({
  useAppStore: Object.assign((select: (state: object) => unknown) => select({}), { getState: () => ({}) }),
}));

// The live file reader subscribes to browser-only state with no SSR snapshot.
vi.mock(import("../../common/MentionPicker"), async (original) => ({
  ...await original(),
  useMentionReads: () => ({ reading: false, failure: null, track: (pick) => pick(), fail: vi.fn(), take: vi.fn() }),
}));
