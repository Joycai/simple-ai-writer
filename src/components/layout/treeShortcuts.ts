
/** 工具行与右键菜单里共用的绑定 —— 标签与行为出自同一个常量。 */
export const COMBO_COLLAPSE_ALL = { mod: true, alt: true, key: "ArrowLeft" } as const;
/**
 * 设计稿写的是 ⇧⌘L，但那已经是「AI 润色」的全局绑定（lib/shortcuts.ts），而两个
 * dispatch 级的绑定撞在一起是静默的：先注册的赢，另一个永远不响。⌥⌘L 空着。
 */
export const COMBO_REVEAL_DOC = { mod: true, alt: true, key: "l" } as const;
export const COMBO_NEW_DOC = { mod: true, key: "n" } as const;
export const COMBO_NEW_GROUP = { mod: true, shift: true, key: "n" } as const;
