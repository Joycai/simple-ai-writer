import { scaffoldProject } from "../../lib/project";
import {
  builtinProfile,
  loadProfileFile,
  parseCategoryList,
  parseFacetSlots,
  resolveWorkspace,
  saveProfileFile,
  setActiveWorkspace,
  type WorkspaceProfile,
} from "../../lib/profile";
import {
  fileEntities,
  normalizeCollections,
  refileCollection,
  removeCollection as removeFromList,
  renameCollection as renameInList,
  renameScope,
  sameCollection,
  scopeHas,
  scopeWithout,
} from "../../lib/lore";
import { useLoreStore } from "../loreStore";
import type { StoreApi } from "zustand";
import type { ProjectState } from "../projectStore";

export function workspaceActions(set: StoreApi<ProjectState>["setState"], get: () => ProjectState): Pick<ProjectState,
  | "reloadCategoryDefinitions" | "setPacks" | "setCategorySlots" | "setCustomCategories"
  | "setCollections" | "fileIntoCollections" | "renameCollection" | "deleteCollection"
> {
  return {
    reloadCategoryDefinitions: async (projectPath) => {
      const selection = await loadProfileFile(projectPath);
      if (get().projectPath !== projectPath || !selection) return;
      const workspace = resolveWorkspace(selection.enabled, selection.customCategories, selection.categoryExtensions);
      setActiveWorkspace(workspace);
      set({ workspace, customCategories: selection.customCategories, categoryExtensions: selection.categoryExtensions ?? {}, customPacks: selection.customPacks, collections: selection.collections });
    },
    setPacks: async (enabledIds) => {
      const { projectPath, workspace, customPacks, customCategories } = get();
      if (!projectPath) throw new Error("Open a project before changing its packs.");

      // A project's own pack beats the built-in of the same id — the same
      // "file overrides built-in" contract profile.json has always had.
      const resolvePack = (id: string): WorkspaceProfile => {
        const pack = customPacks.find((p) => p.id === id) ?? builtinProfile(id);
        if (!pack) throw new Error(`Unknown pack "${id}".`); // UI passes known ids; loud beats silent
        return pack;
      };
      const enabled: WorkspaceProfile[] = [];
      for (const id of enabledIds) {
        if (enabled.some((p) => p.id === id)) continue;
        enabled.push(resolvePack(id));
      }

      const next = resolveWorkspace(enabled, customCategories, get().categoryExtensions);
      if (next.issues.length > 0) {
        console.warn(`[profile] merge problems:\n  - ${next.issues.join("\n  - ")}`);
      }
      // Same selection in the same order — nothing to do (the "clicked the
      // current card" case, like the old same-profile check).
      if (
        next.enabled.length === workspace.enabled.length &&
        next.enabled.every((p, i) => p.id === workspace.enabled[i].id)
      ) {
        return;
      }

      // Persist first: if writing profile.json fails, nothing else has moved and
      // the next open still resolves the previous selection.
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions, enabled: next.enabled, customPacks, customCategories, collections: get().collections, issues: [] });
      setActiveWorkspace(next);
      set({ workspace: next });
      await scaffoldProject(projectPath, next.categories.map((c) => c.id));
      await get().refreshFileTree();
      // The lore index is keyed by category, so it is entirely stale now.
      await useLoreStore.getState().scanProject(projectPath);
    },

    setCategorySlots: async (categoryId, slots) => {
      const { projectPath, workspace, customCategories, categoryExtensions, customPacks, collections } = get();
      if (!projectPath) throw new Error("Open a project before changing slots.");
      const key = categoryId.toLowerCase();
      const category = workspace.categories.find((c) => c.id.toLowerCase() === key);
      if (!category) throw new Error("This category is no longer available.");
      const issues: string[] = [];
      const cleaned = parseFacetSlots(slots, issues);
      if (issues.length) throw new Error(issues.join("\n"));
      const own = customCategories.find((c) => c.id.toLowerCase() === key);
      const inherited = resolveWorkspace(workspace.enabled).categories.find((c) => c.id.toLowerCase() === key)?.slots ?? [];
      if (cleaned.some((slot) => inherited.some((base) => base.id.toLowerCase() === slot.id.toLowerCase()))) {
        throw new Error("A custom slot cannot replace a built-in slot.");
      }
      if (own) {
        await get().setCustomCategories(customCategories.map((c) => {
          if (c !== own) return c;
          const { slots: _previous, ...rest } = c;
          return cleaned.length ? { ...rest, slots: cleaned } : rest;
        }));
        return;
      }
      const nextExtensions = { ...categoryExtensions };
      if (cleaned.length) Object.defineProperty(nextExtensions, key, { value: { slots: cleaned }, enumerable: true, configurable: true, writable: true });
      else delete nextExtensions[key];
      if (JSON.stringify(nextExtensions) === JSON.stringify(categoryExtensions)) return;
      await saveProfileFile(projectPath, { enabled: workspace.enabled, customPacks, customCategories, collections, categoryExtensions: nextExtensions, issues: [] });
      const next = resolveWorkspace(workspace.enabled, customCategories, nextExtensions);
      setActiveWorkspace(next);
      set({ categoryExtensions: nextExtensions, workspace: next });
    },

    setCustomCategories: async (categories) => {
      const { projectPath, workspace, customPacks, customCategories } = get();
      if (!projectPath) throw new Error("Open a project before changing its categories.");

      // Run the list through the same validator profile.json goes through, so a
      // bad id from the UI fails here rather than surviving until the next open.
      const issues: string[] = [];
      const cleaned = parseCategoryList(categories, issues);
      if (issues.length > 0) {
        throw new Error(`Invalid categories:\n  - ${issues.join("\n  - ")}`);
      }
      if (JSON.stringify(cleaned) === JSON.stringify(customCategories)) return;

      const sameDirectories = cleaned.length === customCategories.length &&
        cleaned.every((c) => customCategories.some((previous) => previous.id === c.id));
      const next = resolveWorkspace(workspace.enabled, cleaned, get().categoryExtensions);
      // Persist first, same contract as setPacks.
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions, enabled: workspace.enabled, customPacks, customCategories: cleaned, collections: get().collections, issues: [] });
      setActiveWorkspace(next);
      set({ workspace: next, customCategories: cleaned });
      // A schema/label edit only changes the resolved view. No entity or folder
      // changed, so scanning can only disturb an open draft or fail after saving.
      if (sameDirectories) return;
      await scaffoldProject(projectPath, next.categories.map((c) => c.id));
      await get().refreshFileTree();
      // A removed category hides its entities; an added one may reveal parked
      // ones — either way the index is stale.
      await useLoreStore.getState().scanProject(projectPath);
    },

    setCollections: async (next) => {
      const { projectPath, workspace, customPacks, customCategories, collections } = get();
      if (!projectPath) throw new Error("Open a project before changing its collections.");
      const cleaned = normalizeCollections(next);
      if (cleaned.length === collections.length && cleaned.every((c, i) => c === collections[i])) return;
      // Declaration only — nothing on disk moves. A collection dropped from this
      // list but still named by some entry keeps working; it just stops carrying
      // an author-chosen position (see collectionViews). Unfiling is
      // `deleteCollection`, which is a different intent and says so.
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
        enabled: workspace.enabled, customPacks, customCategories, collections: cleaned, issues: [],
      });
      set({ collections: cleaned });
    },

    fileIntoCollections: async (entities, add, remove) => {
      const { projectPath, workspace, customPacks, customCategories, collections } = get();
      if (!projectPath) throw new Error("Open a project before filing entries.");
      if (entities.length === 0 || (add.length === 0 && remove.length === 0)) return [];

      // 先补声明再写条目：声明只贡献顺序与空集合，但少了它，作者刚建的集合会在管理
      // 面板里缺席，而它明明已经有成员了。
      const fresh = add.filter((name) => !collections.some((c) => sameCollection(c, name)));
      if (fresh.length > 0) {
        const next = normalizeCollections([...collections, ...fresh]);
        await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
          enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
        });
        set({ collections: next });
      }

      // 只重读真的改过的那几条：归集改的是 frontmatter 上一个字段，条目全都留在
      // 自己的文件夹里，没有任何东西会出现或消失。全量重扫在几百条目的项目上是上千
      // 次 IPC，而归一次集常常只动一条。
      const touched = await fileEntities(projectPath, entities, add, remove);
      await useLoreStore.getState().refreshEntities(projectPath, touched);
      return touched;
    },

    renameCollection: async (from, to) => {
      const { projectPath, workspace, customPacks, customCategories, collections } = get();
      if (!projectPath) throw new Error("Open a project before changing its collections.");
      const target = to.trim();
      if (!target || sameCollection(from, target)) return [];

      const loreStore = useLoreStore.getState();
      const touched = await refileCollection(projectPath, loreStore.index, from, target);
      const next = renameInList(collections, from, target);
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
        enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
      });
      set({ collections: next });
      // 取材范围里含旧名字就跟着改名，其余成员不动——不跟的话围栏会指向一个不再存在
      // 的集合，而那个状态下这一摊 AI 一条设定也看不见，且界面上没有任何地方说得出为什么。
      if (scopeHas(loreStore.scope, from)) {
        loreStore.setScope(projectPath, renameScope(loreStore.scope, from, target));
      }
      // 改名重写的是成员条目的 frontmatter，`refileCollection` 刚把名单交回来——
      // 非成员一个字节都没变，没有理由陪着一起重扫。
      await useLoreStore.getState().refreshEntities(projectPath, touched);
      return touched;
    },

    deleteCollection: async (name) => {
      const { projectPath, workspace, customPacks, customCategories, collections } = get();
      if (!projectPath) throw new Error("Open a project before changing its collections.");

      const loreStore = useLoreStore.getState();
      const touched = await refileCollection(projectPath, loreStore.index, name, null);
      const next = removeFromList(collections, name);
      await saveProfileFile(projectPath, { categoryExtensions: get().categoryExtensions,
        enabled: workspace.enabled, customPacks, customCategories, collections: next, issues: [],
      });
      set({ collections: next });
      // 只把被删的这个成员移出范围，其余成员留着——删一摊不该把作者立着的整道围栏放平。
      if (scopeHas(loreStore.scope, name)) {
        loreStore.setScope(projectPath, scopeWithout(loreStore.scope, name));
      }
      // 同 renameCollection：删一摊只摘掉成员条目上的那个字段。
      await useLoreStore.getState().refreshEntities(projectPath, touched);
      return touched;
    },
  };
}
