/**
 * 置顶条目的读写——AI 面板勾选的那份「这次一定要带上」的清单。
 *
 * 从 AiPanel 里搬出来，是因为知识库墙也要读它：取材范围生效时，被置顶的条目即使
 * 在围栏外也照常进上下文，墙上必须把这件事画出来（设计稿 03b 屏 25 的「◆ 你已置顶 ·
 * 越栏生效」）。两处各存一份就会出现「面板说置顶了、墙上说没有」。
 *
 * 按项目一行（`ai:pinnedLore:<projectPath>`）。键里带绝对路径，作者一挪文件夹就不再
 * 匹配——`lib/prefs` 的 `prunePrefsWithPrefix` 负责收尸。
 */

import { resolveLorePins } from "./resolvePins";
import type { LoreEntity } from "./model";
import { pathKey } from "../paths";
import { PINNED_LORE_PREFIX, readPref, writePref } from "../prefs";

export function loadPinnedLore(projectPath: string | null): string[] {
  if (!projectPath) return [];
  try {
    const raw = readPref(`${PINNED_LORE_PREFIX}${projectPath}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function savePinnedLore(projectPath: string | null, paths: string[]): void {
  if (!projectPath) return;
  writePref(`${PINNED_LORE_PREFIX}${projectPath}`, JSON.stringify(paths));
}

export function pinnedEntityDirs(pins: string[], entries: LoreEntity[]): Set<string> {
  return new Set(Array.from(resolveLorePins(pins, entries).values(), (pin) => pin.entity.dirPath));
}

/**
 * 条目搬家之后把置顶重新指过去。
 *
 * 置顶的键是**绝对路径**，而改分类（或改名）会把整个条目文件夹挪走——不重指的话，
 * 批量移动 20 条就等于静默取消这 20 条的置顶。作者不会收到任何提示，要等到下一次运行
 * 读到一段没带人设的正文才发现，那时已经很难把两件事联系起来。
 *
 * 纯函数：读写 prefs 的那一步留给调用方，这样它可以被单测，也可以在一次搬家里只写一次盘。
 * 特征后缀原样带过去——搬家改的是条目住在哪，不是它有哪些特征。
 */
export function repointPins(
  pins: readonly string[],
  moves: readonly { from: string; to: string }[],
  entries: readonly LoreEntity[],
): string[] {
  if (moves.length === 0) return [...pins];
  const byFrom = new Map(moves.map((m) => [pathKey(m.from), m.to]));
  const resolved = resolveLorePins(pins, entries);
  return pins.map((raw) => {
    const pin = resolved.get(raw);
    if (!pin) return raw;
    const to = byFrom.get(pathKey(pin.entity.dirPath));
    if (!to) return raw;
    return pin.facetFile ? to + "#" + pin.facetFile : to;
  });
}
