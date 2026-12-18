/**
 * Screen switching (⌘1‥⌘5 → appStore.showScreen) and the registry behind it.
 *
 * The shortcuts are only as good as the destination they land on, so these
 * assert the *state* a switch leaves behind — a sidebar panel that arrives
 * folded, or a settings overlay still covering the view the author asked for,
 * is a shortcut that appears not to work.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// appStore is browser code: it reads preferences and stamps `<html>` at import
// time. Same minimal stand-ins navHistory.test.ts installs.
vi.hoisted(() => {
  const mem = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  };
  const noop = () => {};
  g.window = {
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
  g.document = {
    documentElement: { setAttribute: noop, getAttribute: () => null },
    addEventListener: noop,
    removeEventListener: noop,
  };
});

import {
  screenNeedsProject,
  useAppStore,
  viewNeedsProject,
  type AppScreen,
  type MainView,
} from "../../stores/appStore";
import { matchesCombo, SCREEN_COMBOS, SHORTCUTS, type Combo } from "../shortcuts";

const go = (screen: AppScreen) => useAppStore.getState().showScreen(screen);
const state = () => useAppStore.getState();

/** A keydown the global listener would see for `combo` (Ctrl form). */
function press(combo: Combo): KeyboardEvent {
  return {
    key: combo.key,
    ctrlKey: !!combo.mod,
    metaKey: false,
    shiftKey: !!combo.shift,
    altKey: !!combo.alt,
  } as KeyboardEvent;
}

beforeEach(() => {
  useAppStore.setState({
    mainView: "editor",
    activeSideTab: "files",
    sidebarCollapsed: false,
    showSettings: false,
    showCommandPalette: false,
    paletteScopeRequest: null,
    roleplayEnabled: true,
  });
});

describe("command palette scope requests", () => {
  it("keeps Cmd+P scoped to documents only for that opening", () => {
    state().openCommandPalette("files");
    expect(state().showCommandPalette).toBe(true);
    expect(state().paletteScopeRequest?.scope).toBe("files");

    state().setShowCommandPalette(false);
    expect(state().paletteScopeRequest).toBeNull();

    state().setShowCommandPalette(true);
    expect(state().paletteScopeRequest).toBeNull();
  });

  it("treats an unscoped programmatic open as an ordinary open", () => {
    state().openCommandPalette("files");
    state().openCommandPalette();
    expect(state().showCommandPalette).toBe(true);
    expect(state().paletteScopeRequest).toBeNull();
  });
});

describe("showScreen", () => {
  it("switches between write, knowledge, and roleplay main views", () => {
    useAppStore.setState({ mainView: "lore-wall" });
    go("write");
    expect(state().mainView).toBe("editor");

    go("knowledge");
    expect(state().mainView).toBe("lore-wall");

    go("roleplay");
    expect(state().mainView).toBe("roleplay");
  });

  it("ignores roleplay when roleplayEnabled is false", () => {
    useAppStore.setState({ mainView: "editor", roleplayEnabled: false });
    go("roleplay");
    expect(state().mainView).toBe("editor");
  });

  it("closes the settings overlay on the way to any other screen", () => {
    for (const screen of ["write", "knowledge", "roleplay"] as const) {
      useAppStore.setState({ showSettings: true });
      go(screen);
      expect(state().showSettings).toBe(false);
    }
  });

  it("dismisses the command palette, whichever screen it lands on", () => {
    for (const screen of ["write", "knowledge", "roleplay", "settings"] as const) {
      useAppStore.setState({ showCommandPalette: true });
      go(screen);
      expect(state().showCommandPalette).toBe(false);
    }
  });

  it("opens settings — and leaves the view underneath alone", () => {
    useAppStore.setState({ mainView: "lore-wall" });
    go("settings");
    expect(state().showSettings).toBe(true);
    expect(state().mainView).toBe("lore-wall");
  });
});

describe("the open-folder gate", () => {
  it("covers knowledge and roleplay, and nothing else", () => {
    const views: MainView[] = ["editor", "lore-wall", "roleplay"];
    expect(views.filter(viewNeedsProject)).toEqual(["lore-wall", "roleplay"]);
  });

  it("says the same thing in the top switcher's vocabulary", () => {
    const screens: AppScreen[] = ["write", "knowledge", "roleplay", "settings"];
    expect(screens.filter(screenNeedsProject)).toEqual(["knowledge", "roleplay"]);
    expect(screenNeedsProject("knowledge")).toBe(viewNeedsProject("lore-wall"));
    expect(screenNeedsProject("roleplay")).toBe(viewNeedsProject("roleplay"));
  });
});

describe("screen combos", () => {
  it("covers every screen exactly once", () => {
    expect(SCREEN_COMBOS.map((s) => s.screen)).toEqual([
      "write", "knowledge", "roleplay", "settings",
    ]);
  });

  it("collides with no other registry entry", () => {
    // ⌘5 is settings' second binding, so its registry row carries a keysLabel
    // rather than a combo — every other listed combo must stay clear.
    const listed = SHORTCUTS.map((s) => s.combo).filter((c): c is Combo => !!c);
    for (const { combo } of SCREEN_COMBOS) {
      const e = press(combo);
      const hits = listed.filter((c) => matchesCombo(e, c));
      expect(hits.length, `${combo.key} matched ${hits.length} registry entries`)
        .toBeLessThanOrEqual(1);
    }
  });

  it("is not swallowed by a shifted or alt'd variant", () => {
    // Mod-Alt-1..3 are the editor's heading keys — exact modifier matching is
    // what keeps ⌘1 from firing on them and vice versa.
    const heading = press({ mod: true, alt: true, key: "1" });
    expect(matchesCombo(heading, { mod: true, key: "1" })).toBe(false);
  });
});
