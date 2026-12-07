vi.mock("../../../lib/mcp/catalogue", () => ({ catalogueState: () => ({}), subscribeCatalogues: () => () => {}, browseCatalogue: vi.fn(), refreshCatalogue: vi.fn() }));
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useSlashCommands } from "../useSlashCommands";
vi.mock("../../../lib/mcp/config", () => ({
  isMcpEnabled: () => true,
  readMcpServers: () => [{ id: "one", name: "<script>server</script>", revision: "1", enabled: true }],
}));
vi.mock("../../../lib/platform", () => ({ IS_TAURI: true }));
vi.mock("../../../lib/mcp/client", () => ({ withMcp: vi.fn() }));
const openSettingsMock = vi.fn();
vi.mock("../../../stores/appStore", () => ({ useAppStore: { getState: () => ({ openSettings: openSettingsMock }) } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
function Menu({ draft, image = false, slides = false }: { draft: string; image?: boolean; slides?: boolean }) {
  return useSlashCommands("chat", draft, () => {}, image, false, slides).panel;
}
describe("slash command menu", () => {
  it("lists built-ins with an unavailable image state and slides state", () => {
    const html = renderToStaticMarkup(createElement(Menu, { draft: "/" }));
    expect(html).toContain("/help"); expect(html).toContain("/mcp"); expect(html).toContain("/imageGen"); expect(html).toContain("/slides");
    expect(html).toContain("slash.imageUnavailable");
    expect(html).toContain("slash.slidesUnavailable");
    expect(html).toContain('disabled=""');
  });
  it("does not cover a completed execution request with suggestions", () => {
    expect(renderToStaticMarkup(createElement(Menu, { draft: "/imageGen draw a tree", image: true }))).toBe("");
  });
});

/** Capture the hook's event boundary without installing a browser-only DOM shim. */
function composer(draft: string, initAvailable = false, slidesAvailable = false) {
  let result!: ReturnType<typeof useSlashCommands>;
  const setDraft = vi.fn();
  function Harness() {
    result = useSlashCommands("chat", draft, setDraft, true, initAvailable, slidesAvailable);
    return result.panel;
  }
  renderToStaticMarkup(createElement(Harness));
  const key = (name: string, shiftKey = false) => ({ key: name, shiftKey, preventDefault: vi.fn() });
  return { result, setDraft, key };
}

describe("slash composer interactions", () => {
  it("sends /init with or without guidance when a project is open", () => {
    for (const draft of ["/init", "/init keep the existing style guidance"]) {
      const { result, key } = composer(draft, true);
      expect(result.keyDown(key("Enter") as never, false)).toBe(false);
      expect(result.prepare()).toBe(draft);
    }
    expect(composer("/init").result.prepare()).toBeNull();
  });
  it.each(["/imageGen"])("lets a complete command reach submission: %s", draft => {
    const { result, setDraft, key } = composer(draft);
    const event = key("Enter");
    expect(result.keyDown(event as never, false)).toBe(false);
    expect(setDraft).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it.each(["/help", "/mcp"])("opens local browsing without sending a model request: %s", draft => {
    const { result, setDraft } = composer(draft);
    expect(result.prepare()).toBeNull();
    expect(setDraft).toHaveBeenCalledWith("");
  });

  it("submits an image request and leaves Shift+Enter and IME untouched", () => {
    const { result, key } = composer("/imageGen draw a tree");
    expect(result.keyDown(key("Enter") as never, false)).toBe(false);
    expect(result.prepare()).toContain("draw a tree");
    const menu = composer("/im");
    expect(menu.result.keyDown(key("Enter", true) as never, false)).toBe(false);
    expect(menu.result.keyDown(key("Enter") as never, true)).toBe(false);
  });


  it("completes a partial command on Enter", () => {
    const { result, setDraft, key } = composer("/mc");
    const event = key("Enter");
    expect(result.keyDown(event as never, false)).toBe(true);
    expect(setDraft).toHaveBeenCalledWith("");
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it.each(["/Users/me/story.md please summarize", "/tmp/story.md", "/ordinary prose"])("sends literal text unchanged: %s", draft => {
    const { result, key } = composer(draft);
    expect(result.prepare()).toBe(draft);
    expect(result.keyDown(key("Enter") as never, false)).toBe(false);
  });

  it("moves forward Tab to the catalogue control but preserves Shift+Tab and IME", () => {
    const { result, key } = composer("/mcp");
    // The real ref points at the rendered panel. Supply the focus boundary here
    // to verify the handler instead of relying on static markup's tab order.
    const panel = result.panel.props.children[0];
    const focus = vi.fn();
    const querySelector = vi.fn(() => ({ focus }));
    panel.props.ref.current = { querySelector };
    const forward = key("Tab");
    expect(result.keyDown(forward as never, false)).toBe(true);
    expect(forward.preventDefault).toHaveBeenCalled();
    expect(querySelector).toHaveBeenCalledWith("[data-slash-control]:not(:disabled)");
    expect(focus).toHaveBeenCalledOnce();
    expect(result.keyDown(key("Tab", true) as never, false)).toBe(false);
    expect(result.keyDown(key("Tab") as never, true)).toBe(false);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("keeps unavailable image commands blocked while allowing ordinary text", () => {
    let prepare!: () => string | null;
    function Harness() {
      const commands = useSlashCommands("chat", "/imageGen a tree", () => {}, false);
      prepare = commands.prepare;
      return commands.panel;
    }
    renderToStaticMarkup(createElement(Harness));
    expect(prepare()).toBeNull();
  });

  it("handles /slides availability, explicit prompt injection, and rejection when unavailable", () => {
    const unavailable = composer("/slides make a 3-slide deck", true, false);
    expect(unavailable.result.prepare()).toBeNull();

    const available = composer("/slides 根据当前文档做一份 3 页演示", true, true);
    const prepared = available.result.prepare();
    expect(prepared).toContain("google_slides_create");
    expect(prepared).toContain("根据当前文档做一份 3 页演示");
  });

  it("routes prefix-matched /sl settings shortcut to the lab pane", () => {
    openSettingsMock.mockReset();
    const { result } = composer("/sl", true, false);
    const findControlButton = (node: any): any => {
      if (!node || typeof node !== "object") return null;
      if (node.type === "button" && node.props?.["data-slash-control"] && typeof node.props?.onClick === "function") {
        return node;
      }
      const children = node.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          const hit = findControlButton(child);
          if (hit) return hit;
        }
      } else if (children) {
        return findControlButton(children);
      }
      return null;
    };
    const settingsBtn = findControlButton(result.panel);
    expect(settingsBtn).toBeTruthy();
    settingsBtn.props.onClick();
    expect(openSettingsMock).toHaveBeenCalledWith("lab");
  });
});

it.each(["/help", "/mcp"])("handles local Enter before chat queuing: %s", draft => {
  const { result, setDraft, key } = composer(draft);
  expect(result.keyDown(key("Enter") as never, false)).toBe(true);
  expect(setDraft).toHaveBeenCalledWith("");
});
it("preserves text after a local command", () => {
  const { result, setDraft } = composer("/help keep this request");
  expect(result.prepare()).toBeNull();
  expect(setDraft).toHaveBeenCalledWith("keep this request");
});
