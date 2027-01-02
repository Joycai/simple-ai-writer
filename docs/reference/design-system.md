# Design System & Theming

> **Status: `living`.** If it disagrees with the code, the doc is the bug.
> Read this before building or restyling **any** UI. `src/styles/tokens.css` is the implementation of these rules.

> **Interactive reference:** run `pnpm prototypes:dev` for the local design studio
> (foundations, component states, and a writing-flow prototype). It consumes this
> system's existing tokens rather than maintaining another palette. Workflow and
> scope: [prototyping.md](prototyping.md).

## Theming

- **Two attributes on `<html>`** (`lib/theme/scheme.ts`): `data-theme` = a built-in id (`paper` / `night` / `stone` / `ink` / `frost` / `indigo`) or an installed theme file's id is the **cascade key**; `data-scheme` = `light` | `dark` is the **polarity**, and `color-scheme` follows it. Anything that needs "is this dark?" — Mermaid, an image's fallback border — reads `data-scheme` via `useScheme()` (the module's only exported reader; `currentScheme()` is its private helper); **nothing reads `data-theme`'s value** (`themeContract.test.ts` guards it), because with theme files installed it is an arbitrary id.
- **Tokens** — `src/styles/tokens.css`, five cascade layers declared once, `@layer tokens.scale, tokens.derive, tokens.scheme, tokens.theme, tokens.user`, and the blocks appear in the file in that same order (LightningCSS rewrites the statement into first-occurrence order when it bundles):
  - `tokens.scale` — L0 scales (spacing, radius, fonts, easing, layout, `--glass-blur`). Theme-independent; a theme file may not touch them.
  - `tokens.scheme` — the **core contract** per `[data-scheme]` — the count is whatever `lib/theme/contractData.ts` (generated from this file) lists as `core`, currently 41: the six grounds, five text tiers, sienna/amber (four), three borders, success/warning/error, the model-type hues (six types × bg/fg = 12), five shadows (incl. `--shadow-drawer`), glass (three). This is what a theme file is expected to write.
  - `tokens.derive` — the **default of every other token** (`contractData.ts`'s `derived` list, currently 188: the extended `--color-*` roles, `--stg`, `--lore`, `--sync`, `--rp`, `--snip`, `--writer`), spelled as `var()` / `color-mix()` over the core, on `:root` or in both `[data-scheme]` blocks when the direction flips ("a lighter card" on paper is "a darker input" at night). A `@supports not (color-mix)` block aliases the mixed ones flat.
  - `tokens.theme` — two kinds of block, both keyed by `data-theme`. **The bases' hand-tunes**: `paper` / `night`'s values for derived tokens (139, identical sets), a token being hand-tuned only when its formula fails to reproduce the designer's value exactly in both schemes — that rule, not taste, decides which block it lives in. And **the built-ins that are not bases**: `stone` / `ink` (石 / 墨, 设计稿 05j「石墨」 — cold grey, 青黛 accent) and `frost` / `indigo` (霜 / 靛, the same 稿's「靛」 — indigo ink, 靛青 accent) declare the **core** tokens (all 41) here and no hand-tune at all, because the base layer is keyed by polarity and has nowhere to put a third light theme. A theme sets its own `data-theme`, so no hand-tune reaches anything but `paper` / `night` — every other theme's derived tokens fall back to `tokens.derive`, which is why the 青黛 accent recolours the settings switches, the knowledge-base category dots and the sync risk rail instead of leaving them sienna. `contract.ts` therefore subtracts core from `derived`: the tier is `tokens.scheme`'s to decide, never a layer's.
  - `tokens.user` — the author's theme files, installed at runtime by `lib/theme/install.ts` as one `<style id="theme-user">` holding `[data-theme="<id>"] { … }` per usable file (validated by `lib/theme/validate.ts` against the contract in `lib/theme/contractData.ts`: core and derived tokens only, one selector, no at-rules). A file that writes twelve lines stands on `tokens.scheme` + `tokens.derive` for the rest.
- **Adding a token**: core → both `tokens.scheme` blocks; derived → a formula in `tokens.derive` **and**, if the designer gave exact values, both `tokens.theme` blocks. `themeContract.test.ts` pins parity in each layer, and its dangling-reference guard fails on any `var(--x)` no file declares — three PRs in 2026-09 fixed exactly that bug class (`--color-danger`, `--color-red`, `--color-text`) with nothing catching it.
- **Global** — `src/styles/global.css` (resets, scrollbar, focus ring, reusable keyframes, reduced-motion)
- **Components** — CSS Modules per component (`*.module.css`); read from tokens, never raw values. The editor's syntax colours are tokens too: `lib/editor/highlight.ts` hands CodeMirror stable `.tok-*` class names and nothing else, and `CodeEditor.module.css` colours them.
- **Theme Modes** — dark, light, system (auto-detect); `app:theme` is the mode, `app:themeLight` / `app:themeDark` name the theme for each polarity (a file's id, or one of the six built-ins — `paper` / `stone` / `frost` light, `night` / `ink` / `indigo` dark), and `lib/theme/install.ts` resolves which one actually applies — the file, or the built-in when the file is absent or unusable — before `applyThemeId()` writes both attributes.
- **Drawing a theme's own colours** (the settings swatch, 设计稿 05i): give the element `data-theme` + `data-scheme` itself. `tokens.scheme` and `tokens.user` then declare the core tokens *on that element*, which beats the settings page's `--stg-*` remap arriving by inheritance — no values are read in JS, and built-ins and user themes are drawn by the same rule. Use only **core** tokens inside such an element: a derived token defaulted on `:root` resolves there, with the page's polarity, and inherits down wrong.

## Visual Language (视觉规范)

### 主界面主题菜单

顶栏的主题入口常驻，窄于 900px 可用宽度时收成图标，语言留在更多菜单。
明暗模式（浅色／深色／跟随系统）在一级，外观主题、字体方案（含内置四种与 `harmonyos` / `misans` 可下载字体包状态与点选下载／重试）、Markdown 配色及 Markdown 排版在二级；
跟随系统时二级外观列表分浅、深两组，分别保存偏好，不退出跟随系统。
两级浮层通过 portal 挂到 body，背景、文字、边框、阴影、选中与焦点均读主题令牌；
只有色样局部声明主题作用域，避免菜单继承待选主题的配色。

子菜单优先向右，放不下则向左；两侧都不够时原位显示子页并提供返回按钮，
避免窄窗口出现横向溢出。子页独立按自身高度限制位置，避免长列表越过短窗口底部。
窄窗口点击才进入子页；鼠标在并排菜单之间切换时保留键盘焦点，避免焦点所在子菜单
卸载后 Esc 失效。列表限高滚动，主题名允许换行。上下键循环、Home/End
跳首尾，右键或 Enter/Space 进入子菜单，左键／Esc 返回父项；一级 Esc
关闭并归还触发器焦点，Tab／Shift+Tab 关闭后继续向后／向前移动。点击选项立即应用并关闭，不做悬停换肤。
首次打开加载完整注册表并刷新本地字体包状态，坏主题禁用并指向外观设置；字体包删除与主题文件管理留在设置。
AI 伴侣入口收敛到顶栏右侧按钮与面板标题，提示实际绑定的 Ctrl+J／⌘J（切换收起／停靠／宽浮层三态 `AiDrawer`）；Ctrl+K／⌘K 仍为命令面板。

### 编辑工作区的尺寸适配

侧栏偏好宽度保持 160–500px；实际显示宽度还要给正文预留至少 360px，并扣除
两侧图标轨与 4px 拖动手柄。这个上限由 CSS 计算，缩小窗口不回写偏好，放大后恢复。
拖动从实际显示宽度开始，超过当前上限的距离不累积，避免反向拖动时出现空行程。

编辑区使用 `ResizeObserver` 只发布「是否可分屏」的变化，不逐像素写 store。
正文可用宽度不足 721px（两栏各 360px 加分隔线）时，所选分屏临时显示编辑单栏，
顶栏同步显示实际模式并只提供编辑／预览；恢复宽度后重新分屏。主动选择单栏覆盖原
分屏选择。原因是默认分屏在 900px 窗口下每栏仅约 276px，不能承担正常写作。

首页空状态和文件说明页共用可滚动内容区，底栏留在滚动区外；短内容用自动外边距
居中，长内容从顶部开始，避免居中溢出导致开头不可达。按编辑区宽度收紧标题和留白，
提示卡在 720px 以下改单列；窗口高度不超过 700px 时进一步压缩纵向间距。

底栏按编辑区宽度让位：≤1000px 隐藏 AI 快捷入口、≤800px 隐藏引用统计、
≤640px 隐藏累计字数、≤480px 标记按钮仅显示符号。完整名称保留在 aria-label
和 tooltip 中；选区状态及清除入口保留，极长状态可在该组内水平滚动。固定高度内
不折行，避免正文高度随标记状态改变。

The UI targets a restrained, modern **Apple-like aesthetic**. These rules are the source of truth.

### 核心原则 (Principles)
1. **令牌优先** — Always consume tokens (`var(--…)`). Never hardcode colors, shadows, radii, or easing in component CSS. If a value is missing, add a token, don't inline it.
2. **单一克制强调色** — One sienna accent (`--color-accent` → `--color-sienna`, light `#A0522D` / dark `#D9925B`). Tints via `--color-accent-tint` (base fills) and `--color-accent-tint-strong` (hover/selected fills). **No multi-color gradients on interactive elements.** There are no decorative colour gradients in the app today (no gradient text, logo, dot or badge). The `*-gradient()` uses that exist are all token-coloured, hard-stop or single-hue, and none sits on an interactive fill: repeating stripes as a semantic hatch (placeholders, 「不放字」 margins, an imported format, a dashed rule), the knowledge-base wall's grid-paper lines, the highlighter underline behind lore mentions / the editor's AI target range (hard stop at 72–76%), fade scrims and masks at an overflow edge, one loading shimmer (`AgentChat` image placeholder) and the image preview's transparency checkerboard.
3. **克制精致动画** — Short durations (120–320ms), Apple easing curves, subtle motion ("barely perceptible but smooth"). Avoid large/bouncy movement except brief spring accents.
4. **分层海拔** — Depth comes from the layered shadow scale, not borders alone. Pick the smallest shadow that reads.
5. **无障碍** — All motion must degrade under `prefers-reduced-motion` (handled globally in `global.css`: movement drops via `--motion-shift`, opacity fades stay — so a keyframe that moves must multiply its offset by `var(--motion-shift)`; infinite decorations set `animation: none` locally; spinners keep turning). Keyboard focus uses the unified `:focus-visible` ring, not just a border-color swap.

### 令牌速查 (Token reference — `tokens.css`)
- **Easing**: `--ease-out` (enter/expand, default), `--ease-spring` (brief pop accents only), `--ease-in-out` (symmetric size/position), `--ease-settle` (in-place folds, chips and snaps in settings — fast start, soft landing, no overshoot).
- **Transitions**: `--transition-fast` (120ms, hover/press), `--transition-menu` (160ms, popovers/menus/switcher indicator), `--transition-base` (200ms), `--transition-slow` (320ms, panels/drawers). All pre-bound to `--ease-out` — use them only in `transition:`, never in `animation:` alongside another timing function (e.g. `animation: name var(--transition-base) var(--ease-out)` silently invalidates the entire shorthand). **侧栏折叠 is a decision change from this**: `.sidebar` (`Sidebar.module.css`) animates *nothing* when it collapses. `width` is a layout property on a flex child that never unmounts (`App.tsx` only swaps the class), so every frame of a 320ms collapse hands the `flex: 1` content column a new width and makes CodeMirror re-measure wrapping — ~19 forced relayouts of the whole document column per toggle — and the trigger is re-clicking an already-active IconRail tab, i.e. the same button as a 100+/day tab switch. It is deliberately zero-transition (`plans/031-sidebar-collapse-no-transition.md`); don't "fix" it back, and don't shorten it to 120ms instead — there is no compositor-only way to collapse a flex sibling. The token itself is unchanged and still right for drawers and panels.
- **Radius**: **Editorial Studio 5-tier scale** (`4 / 6 / 10 / 14 / 999px`, updated 2026-12-18): `--radius-xs` (`4px`) → `--radius-sm` (`6px`) → `--radius-md` (`10px`) → `--radius-lg` / `--radius-xl` (`14px`) → `--radius-pill` / `--radius-round` (`999px`), plus semantic roles (`--radius-micro` / `--radius-control` / `--radius-surface` / `--radius-overlay`). All component CSS modules keep reading `var(--radius-*)` (or sanctioned `0` / `50%` / `999px`, enforced by `uiContract.test.ts`); never hardcode arbitrary pixel radii.
- **Shadow (elevation)**: `--shadow-sm` (resting cards/inputs) → `--shadow-md` (raised) → `--shadow-lg` (popovers/menus/dropdowns) → `--shadow-xl` (modals); `--shadow-lift` (scheme-keyed in `tokens.derive`: subtle text-tinted shadow in light, `rgba(0, 0, 0, 0.45)` in dark — never a light glow) and `--shadow-selected` for Editorial Studio interactive surfaces; `--shadow-drawer` is the side-cast shadow for panels that slide in from an edge. `--shadow-focus` for focus rings. Each theme defines its own set (dark deeper, light subtle).
- **Accent**: `--color-accent`, `--color-accent-hover`, `--color-accent-ring`, `--color-accent-tint`, `--color-accent-tint-strong`; `--color-on-accent` is scheme-keyed (`var(--color-bg-surface)` in light, `var(--color-bg-base)` in dark).
- **Tags**: `--color-tag-bg` / `--color-tag-text` for the neutral badge. Model-type tags get one hue each — `--color-type-{text,multimodal,vision,image,video,asr}-{bg,fg}` — so a model list is scannable without reading the labels.
- **Surfaces & Borders**: `--color-bg-base` (canvas/gutter) → `--color-bg-surface` (floating paper/card/active segmented pills — always **lighter** than `--color-bg-base` in both light and dark schemes) → `--color-bg-chrome` (derived 92% surface tint for topbar/chrome) → `--color-bg-elevated`, plus `--color-bg-hover` for a *neutral* row hover, `--color-border-strong` (a neutral strong border step, not the companion hue), `--color-border-subtle` / `--color-border-hairline` / `--color-track` for restrained dividers. Use accent tint for **selected**, `--color-bg-hover` for merely **hovered** — tinting a hover reads as a selection that isn't there.
- **Glass**: `--glass-bg-strong` + `--glass-blur` (the editor's floating find/replace bar and go-to-line dialog — the only glass surfaces); `--glass-bg` and `--glass-border` are core-contract tokens that no component currently reads.
- **Typography & Controls**: `--font-serif` (body/editor), `--font-sans` (UI chrome/labels), `--font-mono` (code, numeric, prefix editor). Size scale `--font-size-2xs` 10 → `--font-size-3xl` 44 (with `--font-size-base` 14), line-height ladder `--leading-none` (1) → `--leading-manuscript` (1.95), weight ladder `--weight-{normal,medium,semibold}` (`400/500/600`), spacing scale `--space-half` (`2px`)..`--space-9` (`56px`), and control height ladder `--control-h-2xs` (`22px`) → `--control-h-row-lg` (`44px`). Serif/sans are **swapped per font scheme** (see below); mono is fixed.
- **Layering (`--z-*`)**: `--z-drawer` (60, full-window settings/archive overlays) → `--z-panel` (100, AI drawer & floating bars) → `--z-modal` (200, dialogs/command palette) → `--z-modal-nested` (500, modals stacked above another modal) → `--z-popover` (1000, portaled menus/dropdowns) → `--z-lightbox` (1200, full-screen image viewers) → `--z-critical` (1500, error boundary). Component CSS modules must use `--z-*` tokens for any stacking layer `>= 50` (`uiContract.test.ts`).

### 字体方案 (Font schemes — `data-font`)

User-switchable CJK × Western pairings, selected in Settings → 外观. Chosen like themes: `<html data-font="…">` + override blocks in `tokens.css` that follow `:root` (equal specificity → later block wins). State + persistence live in `appStore` (`fontScheme` / `setFontScheme`, the `app:fontScheme` preference, re-applied on load). **Nothing is bundled.** Two kinds of scheme, shown as two bands in Settings (设计稿 05n):

- **System** (`manuscript` / `song` / `hei` / `kai`) name faces the OS already has, each with a full Win/Mac/Linux fallback stack.
- **Downloaded** (`harmonyos` / `misans`) name a font the author downloads the first time they pick it. The *stack* is still a static `tokens.css` block (family first, then `hei`'s stack) — so exports, samples and print need no branch — and only the `@font-face` bytes arrive at runtime, served by the `ai-writer-font:` scheme. Until they're here the family simply isn't found and the stack falls to `hei`. Why each piece is the way it is: `docs/feature/downloadable-fonts-plan.md`.

| `data-font` | 名称 | 西文 | 中文正文 | 观感 |
|-------------|------|------|----------|------|
| `manuscript` (default) | 手稿 | Spectral → Georgia | 宋体回退 | Current look, unchanged |
| `song` | 宋体书卷 | Georgia / Cambria | 思源宋 → 苹方宋 → SimSun | Printed-book serif |
| `hei` | 黑体清晰 | 系统无衬线 | 苹方 → 微软雅黑 → 思源黑 | All-sans, modern screen |
| `kai` | 楷体临帖 | Iowan / Georgia | 楷体 → STKaiti | Handwritten manuscript |
| `harmonyos` | 鸿蒙黑体 | HarmonyOS Sans SC（下载） | 同左，回退到 `hei` | All-sans, HarmonyOS |
| `misans` | MiSans | MiSans（下载） | 同左，回退到 `hei` | All-sans, MiUI |

Each scheme overrides **both** `--font-serif` (editor body) and `--font-sans` (UI); `hei` points serif at a sans stack to make the whole app sans. To **add a scheme**: append a `[data-font="…"]` block in `tokens.css`, extend the `FontScheme` union + `FONT_SCHEMES` array in `appStore.ts`, add an entry (with a `previewFont` mirroring the serif stack) to `SYSTEM_FONTS` in `settings/panes/AppearancePane.tsx`, and add `systemSettings.appearance.font*` labels to both locales. A **downloaded** scheme differs in two places: its id goes into the `FontPackId` union + `FONT_PACK_IDS` (`lib/theme/fontPacks.ts`) rather than straight into `FontScheme` — `FontScheme` already spreads `FONT_PACK_IDS` — and into `PACK_FONTS` rather than `SYSTEM_FONTS`. It also needs its package pinned in `scripts/gen-font-packs.ts` (run it with `--verify`) and entries in `FONT_PACK_SOURCES` + `FONT_PACK_LICENSE`; its `tokens.css` block and locale labels are the same as a system scheme's.

### Markdown 排版主题 (Markdown themes — `data-md-theme`)

Every rendered-markdown surface — the editor preview pane, lore entry/facet previews, exported HTML and print/PDF — shares one look, picked in Settings → 外观. Implementation: `src/lib/theme/markdownThemes.ts`.

Why CSS-in-TS instead of a `.module.css`: exported HTML is self-contained, so the same rules must be serialised into a `<style>` tag with no build step and no `tokens.css` around them (the palette is generated into the file by `lib/theme/export.ts`). One generator means the printed file matches what the author read; a stylesheet plus a hand-kept export copy would drift on the first tweak. This is the **only** sanctioned CSS-in-TS in the app.

**Typography theme files** sit beside the built-ins (`docs/feature/theme-system-plan.md` §5): a `.css` with `--theme-kind: markdown` in `appDataDir/themes/` or a project's `.ai-writer/themes/`, fenced to `.md-body` by `lib/theme/validate.ts` (every selector starts there; `@font-face` / `@keyframes` allowed; `url()` relative or `data:` only, inlined as `data:` on install and export). The file is installed as a second `<style>` after the generator's, its selectors prefixed `html[data-md-theme]` so it wins over the built-in it extends, and `data-md-theme` names that built-in. The settings samples are sandboxed `<iframe srcdoc>` frames carrying the export's stylesheet (`lib/theme/sample.ts`) — never `allow-same-origin`. **Downloadable examples** live in [`themes/`](../../themes/README.md) at the repo root — 莫兰迪花园 / Morandi Garden (light/dark appearances sharing one typography theme), 学报 / Journal (numbered sections, booktabs tables) and the 物理猫 Phycat suite (eleven appearance themes, eight light and three dark, plus the two typography themes they pair with: 气泡 bubbles for the light band, 灯带 neon for the dark one) — with the author-facing guide: both kinds' anatomy, the knob table, the core-token table, the two fences, the assets convention. `themeExamples.test.ts` holds every file there to the runtime's own predicates for its kind, so a sample can never teach a rule the validator would drop.

| `data-md-theme` | 名称 | 观感 |
|-----------------|------|------|
| `manuscript` (default) | 手稿 | Serif, centred headings, 2em paragraph indent — fiction |
| `clean` | 素雅 | Sans, left-aligned, airy — reports, weeklies, docs |
| `magazine` | 杂志 | Display headings, section rules, drop cap — long-form |
| `wechat` | 公众号 | Centred headings with accent bars, compact body |
| `typewriter` | 打字机 | Monospace, visible `#` markers |

Rules of the road:

- A theme is a bag of `--md-*` custom properties consumed by shared base rules, plus an optional `rules` string (`&` = container selector) for signature touches. **Colours stay in design tokens** — that's what makes every theme follow dark/light for free.
- Containers carry the global `md-body` class (`MD_BODY_CLASS`); the theme comes from `data-md-theme` on `<html>` (state in `appStore.markdownTheme` — a built-in id or a theme file's id, persisted as the `app:markdownTheme` preference in `config.db` — see `lib/prefs`; for a file, the attribute names the built-in it extends). Nothing pins a theme to one container any more: the settings samples are frames of their own, and a theme file could not have been pinned that way.
- **Size belongs to the surface, not the theme.** Surfaces set `--md-size` (preview pane 17px, lore entry 15px, facet field 14px, picker sample 10px); themes may only nudge it via `--md-scale`. The base defaults sit in `:where()` (zero specificity) because the stylesheet is injected *after* the app's CSS modules and would otherwise beat a plain surface class.
- **Preview zoom is not a `--md-size` change.** The editor preview's zoom control (`components/editor/Preview.tsx`, ladder + snapping in `lib/editor/previewZoom.ts`, persisted as `appStore.previewZoom` / `app:previewZoom`) sets CSS `zoom` on `.page` instead. Scaling `--md-size` would move type and leave every illustration, table and code block at its old size, because those are sized in px or in percentages of the measure — a "zoom" that only grows the words is the wrong feature. `zoom` also re-lays-out at the new scale rather than painting a transform, so glyphs stay crisp and the scrollbar reports the real height. It comes with one obligation: `zoom` scales the *used* width too, so the measure must divide it back out (`max-width: calc(var(--editor-max-width) / var(--preview-zoom))`) or a zoomed page grows wider than its pane and the manuscript scrolls sideways. Verified in-engine across 0.5×–3×: page width pins to the measure, images scale, no horizontal overflow.
- To **add a built-in theme**: append an entry to `MARKDOWN_THEMES` (id, zh/en label + desc, vars, optional rules), extend the `MarkdownThemeId` union + `MARKDOWN_THEME_IDS`, and add the id to `BUILTIN_MARKDOWN_IDS` in `lib/theme/manifest.ts` (it becomes a reserved file name). The settings picker, persistence and export pick it up with no further wiring. An author adds a theme by dropping a file in the folder instead.

### 组件模式 (Required patterns)
- **Primary button**: solid `--color-accent`; hover → `--color-accent-hover` + `translateY(-1px)` + `--shadow-sm`; active → `translateY(0) scale(0.98)`; disabled → reduced opacity. Never opacity-only hover.
- **Tinted/secondary button**: `--color-accent-tint` bg + `--color-accent` text; hover → `--color-accent-tint-strong` (or solid accent + white text); active → `scale(0.96–0.98)`.
- **Icon/tab/control press**: `:active { transform: scale(0.92–0.96) }`.
- **Chrome surfaces** (sidebar, icon rail, title bar, editor strip, AI drawer): **opaque** ground tokens (`--color-bg-surface` / `--color-bg-base`), no blur — see "Known deltas" under AI 面板设计语言 below for why the drawer isn't glass. Glass (`--glass-bg-strong` + `backdrop-filter: var(--glass-blur)`, always paired with `-webkit-backdrop-filter`) is only for panels floating over the editor text.
- **Modals**: overlay `animation: fadeIn 200ms var(--ease-out)` + `backdrop-filter: blur(8px)`; panel `scaleIn 240ms`, `--radius-xl`, `--shadow-xl`. `global.css` doubles `.modal-closing.modal-closing` and `.modal-closing.modal-closing > *` (`0-2-0`, `fadeOut` / `scaleOut` 160ms) on purpose so exit rules beat later-loaded CSS Module single-class entrances (`0-1-0`, same cascade reason as `:focus-visible:focus-visible` below — do not simplify to a single class). Right-hand `ModalShell` drawers override with `.overlay:global(.modal-closing) .drawer` (`slideOutRight 160ms var(--ease-out) forwards`); full-screen HUD overlays whose direct children carry positioning transforms (e.g. `ImageLightbox` `.toolbar` uses `translateX(-50%)`) opt out via `.overlay:global(.modal-closing) > * { animation: none; }`.
- **Popovers / menus / dropdowns**: `slideUp 160ms var(--ease-out)` + `--shadow-lg`.
- **Select (下拉选择)**: use `components/common/Select`, never a native `<select>` — the browser's option popup can't be themed, so it renders OS furniture regardless of tokens. The trigger reads as a text input (`--color-bg-surface`, so the settings `--stg-*` remap reaches it); the menu portals to `<body>` like ContextMenu — app chrome by design, which also keeps it clear of `overflow` clipping in drawers. Selected option = accent tint + accent text per the list-item rule. The menu is **at least** the trigger's width and grows to its longest option, capped at the viewport edge — a trigger sized to its current value (「未绑定」) must not squeeze every other option to an ellipsis. A Select that is a form field's control spans the field like the text inputs beside it (the trigger is a `<button>`, which otherwise shrinks to its value in block flow). Surfaces with their own input dialect (AI panel inset/mono, lore paper) re-skin the trigger by passing a class **doubled in their own module** (`.x.x { … }`) — 0-2-0 outranks the base class deterministically, where a single class would tie and fall to bundle order.
- **Reusable keyframes** (in `global.css`): entrances `fadeIn`, `scaleIn`, `slideUp`, `slideInRight`, `dropIn`, `riseIn`; exits `fadeOut`, `scaleOut`, `slideOutRight` (promoted out of lazy-loaded `ProvidersModels.module.css` so non-settings drawers can use it on cold start); indicators `blink`, `pulse`, `pulseDeep`, `spin` — reuse these, don't redefine per component.
- **Combobox (自由文本 + 补全)**: use `components/common/Combobox`, never `<input list>` + `<datalist>` — same reason as Select: the native suggestion popup is OS furniture (a white system pill under a dark-themed field). The field stays a plain `<input>` wearing the caller's own class; only the menu is ours, and it reuses `Select.module.css`'s menu/option classes so the two dropdowns read as one family. Suggestions never constrain the value; a suggestion equal to the current text isn't offered back.
- **Shared primitives (`src/components/common/`)**: reuse `Button`, `SegmentedControl`, `Badge`, `Spinner`, and `EmptyState` alongside `Select`, `Combobox`, `Slider`, `ModalShell`, `ConfirmDialog`, and `ContextMenu` instead of re-declaring local button/badge/spinner/empty-state styles in new or refactored views.
- **Selected/active list items**: `--color-accent-tint` fill + `--color-accent` text.
- **Focus ring**: `global.css` declares it as **`:focus-visible:focus-visible`**, and the doubling is load-bearing — do not "tidy" it back to one. The ring is a `box-shadow`, so it competes with any component rule that sets `box-shadow` on the same element, and the app's usual button reset (`.btn { all: unset }`) ties a single `:focus-visible` at 0-1-0. Ties fall to source order and CSS Modules are injected **after** `global.css`, so the reset used to win: the control focused with nothing on screen. At 0-2-0 no single class can tie it, while a component that shows focus its own way (`.input:focus-visible { box-shadow: none }` in AgentChat, where the whole row lights up via `:focus-within`) still wins on order. `focusRing.test.ts` ratchets the selector.
- **Density tiers inside a resizable panel**: use a **container query** on the panel (`container-type: inline-size`), not the width in `appStore` — while a resize handle is being dragged the width lives in a CSS variable and the store value is the *pre-drag* one, so a JS breakpoint changes tier only on mouse-up. Mind the off-by-one: the query measures the panel, and the sidebar's 1px right border is inside its width (border-box), so a 240px rail is a 239px container — see `components/layout/RecentProjects.module.css`. A container query can swap layout but not words: render both label spellings and let it hide one. **An `@container` rule needs an ancestor that declares `container-type`, and when there is none it silently never matches.** No warning, no test: the theme cards' wide 「详情」 card shipped asking for 2 columns in a 1-column grid that way. Declare the container in the same CSS file as the query, on the nearest box whose width is the one the tier is about (there it is the card `.grid`, not the settings pane).

### 设置页色系 (Settings surface — `src/components/settings/**`)

设计稿 05a gives the settings page its **own warm-paper family** — same hues as the workspace but one step lighter (page `#FBF7EE`, inputs `#FFFDF6`, its own sienna `#A9512B`) — and its own heading serif (Source Serif 4 / Noto Serif SC via `--font-serif-settings`). Implementation decisions:

- **Tokens**: the palette lives in `tokens.css` as `--stg-*`, defined per theme. The mockup only specifies light; the night block maps each `--stg-*` role onto the existing night ramp so dark mode follows without a second design pass.
- **One remap, not eighteen restyles**: every settings module consumes the same `--color-*` vocabulary as the rest of the app, so `SettingsPage.module.css` re-points those roles (including `--color-accent*` and `--shadow-focus`, because derived tokens on `:root` resolve at their declaration site) at `--stg-*` **once on `.page`**, and `sync.module.css` repeats the remap on `.panel`. Element-level exceptions that the mapping can't express (kbd 键帽, stat cards `#F7F1E2`, hint blocks `#F8F2E3`) read their `--stg-*` token directly. (`--stg-bar` `#C68B5A` used to paint the usage bar; since 2026-09 that bar is segment-coloured — see 用量计量条的分段色 below. The token stays defined so themes that declare it keep validating, but nothing paints it.)
- **用量计量条的分段色** `--usage-seg-{input,cache,output,count,duration,other}`（`tokens.derive`，**不在 41 个核心契约里**）：用量页明细行那根条，**长度**是调用次数相对同批最大值（没变），**颜色**是这笔钱花在哪一种量上。五个具名段各借一个已有的语义色相（输入←`--color-type-text-fg`、缓存←`--color-success`、输出←`--color-sienna`、张数←`--color-type-image-fg`、时长←`--color-type-video-fg`），第六段是中性的 `color-mix(--color-text-dim, --color-border 25%)`，表示「这笔钱分不出来」——**它弱是因为它没内容**，不是第六个维度。段→类名的映射是 `UsagePane.tsx` 里一张**静态** `Record`（`cssModuleClassRefs` 那条守卫对模板字符串下标失明，动态拼类名打错字不会报错）；段的顺序只在 `lib/ai/usageMeter.ts` 定义一次。外观主题不声明这六个就跟着公式走，想定制直接声明同名 token 覆盖。可辨性量过：六色两两 15 对，paper 最小 ΔEok 0.100、night 0.099；六套内置主题里最弱的是 `ink` 的「张数/时长」0.067。
- **Portals escape the remap** on purpose: `ConfirmDialog` renders through `ModalShell`'s portal and keeps the app-wide manuscript palette — a modal is app chrome, not settings furniture.
- **Toggle switch** (`settingsUi.module.css .toggle`, the app's only switch): 38×22 pill track (`--radius-pill`) with a 1px border and a 16×16 circular knob. OFF is a paper inset (`--stg-card-head` / `--stg-border-menu`, knob `--stg-knob`), ON dyes track+border `--stg-accent` with a `--stg-bg-input` knob. `--stg-knob` is `--color-text-muted` on the settings surface (paper/night fallback `#A99C7F` / `#8E8271`). Native checkboxes in settings get `accent-color: var(--color-sienna)` to match.

### 知识库设计语言 (Lore surfaces — `src/components/lore/**`)

设计稿 03a（claude.ai/design 项目 → `03a 设定集 · 条目与类型 Lore A` / `03b 设定集 · 集合 Lore B`）给知识库一套**索引卡**语汇：网格纸墙上的微旋转硬阴影卡片、六色分类系统、880×760 的成对模态。实现为 `tokens.css` 里的 `--lore-*` 族（per theme；夜间是把每个角色映射到既有夜色阶的推导，设计稿只给了纸色）。

- **分类六色** `--lore-cat-{character,location,item,event,faction,concept}`：分类圆点、实体头像底、候选徽标共用。映射入口是 `src/components/lore/catColor.ts`（墙与详情共用；未知分类 id 哈希进同一调色板，保证跨会话稳定）。**不要**在组件里再写分类→颜色的字典。
- **卡片墙**：墙底 `--lore-wall-bg` + 36px 网格线 `--lore-wall-grid`；索引卡硬阴影三档 `--lore-card-shadow{,-lg,-hover}`（硬偏移阴影是索引卡的"纸感"，不是海拔——不要换成模糊阴影）。卡片微旋转 ±0.4deg 由实体 id 哈希得出，悬停回正。
- **模态外壳**：`#FBF8F0` 面板 + `--color-border` 边 + `--lore-shadow-modal`（0 12px 48px）；footer 一律 `--color-bg-inset`（#F1E8D5）条 = 左侧斜体说明 + 右侧 取消(轻)/次/主 三级按钮。共用外壳类在 `LoreImproveModal.module.css`（Meta/AiHub/ImageGen/FacetAssist 四个模态借用，改类名前先查引用）。880×760 画幅用 `.panelWide`。
- **diff 绿**：AI 新增内容（改写对照的新行、新标签、建议别名、拆分"新条目"注）一律 `--lore-add-bg`/`--lore-add-text`；改写对照的"新增行"判定是**行级包含**（不在原文的非空行），够用即可，不是真 diff。
- **拆分归属色**：保留 `--lore-split-keep` / 新条目 `--lore-split-a`/`-b`（方案卡色块与正文底色一一对应）。
- **待完善黄**：复用 `--color-warning-bg/-text`；特征的"待完善"（auto 模式且无关键词）是**派生态**，不是存储字段——v2 起它以详情行/表单里的一句警示文案出现，不再是徽标。
- **输入底**：lore 模态里的 textarea/编辑器用 `--lore-bg-input`（#FFFDF6），比卡面再亮半步。
- **mono 纪律**：字数、id、置信度、状态计数（`已接受 1 · 待处理 2`）一律 `--font-mono`——与 AI 面板同规。
- **取材范围与集合入口**：墙上筛选行右侧提供「集合筛选」（`lore/collections/CollectionMenu.tsx`）与「AI 取材范围」（`lore/collections/ScopePicker.tsx`）两个各自专注的单列下拉菜单，AI 侧栏复用 `ScopePicker.tsx`（单行紧凑骑缝带 + 切换弹层）。设计稿里要靠多候选提取、条目版本才画得出的区域只落了结构与空态，清单见 [`ui-landing-records.md`](../feature/ui-landing-records.md)。

#### v2 · 条目 = 主条目 + 特征 + 配图（设计稿屏 14/15/16）

设计稿后来加的三屏把知识库条目重述成**三段结构，直接对应磁盘上的三样东西**：`index.md`（主条目）、若干带 frontmatter 的 `*.md`（特征）、`images.md`（配图）。界面照着数据模型分栏（`LoreFacet` 的 mode/keys/group/priority、`LoreImage.desc`），不为界面加字段。

- **详情页三栏**（屏 15，`LoreDetail`）：`主条目 320px | 特征 flex | 配图 300px`。关系与出场不在详情页里（要接关系图谱时按新稿重开一栏，不要复活旧的空态栏）。左栏底部的 mono 文件树是这套语汇的锚：作者随时能看见条目在磁盘上长什么样。
- **每一栏自己滚**（屏 15 的三栏结构 = 三个 `flex-shrink:0` 栏首 + 三个 `overflow-y:auto` 主体 + 钉在栏底的落款）：主条目栏也照此拆成 `.indexHead` / `.indexScroll` / `.indexFoot`。**别让栏本身当滚动盒**——栏自己 `overflow-y:auto` 时，flex 会把渲染好的 markdown 压到低于内容高度，而它不裁剪，正文就画到栏底落款上（出过一次，量法见 [`ui-landing-records.md`](../feature/ui-landing-records.md)）。栏首独立钉住还有第二个理由：三栏的 head 在设计稿里是齐平的一条基线，跟着正文滚就散了。
- **注入语义写在每一行上**：常驻 = 3px `--color-sienna` 左边（它总会进上下文）、自动 = `--color-border-strong` 描边徽标、手动 = 灰描边徽标 + `opacity:.75`（要手动点名才进去）。**状态组用虚线框收拢成员**，组头列名称与判断条件。组内按取材优先级降序，每行显示 `优先级 N · 字数`，多个成员可供同一段描写取用。
- **特征编辑弹窗**（屏 16，`FacetEditModal`）：640px 单列，字段顺序 名称 / 注入方式 / 触发词 / 状态组·优先级 / 正文。注入方式是**三行单选**、每行自带"什么时候会注入"的一句话——这句话就是旧版左栏「检索行为」说明卡的替代品，说明贴在选项上比贴在角落有用。左侧的特征列表也一并删了：列表现在是详情页的特征栏（屏 15），弹窗只编辑打开它的那一条。正文右下角 `字数 ≈ tokens`（`estimateTextTokens`，与预检同一把尺）。
- **特征关联配图**：编辑器在正文下显示关联图的缩略图、全尺寸预览和解除关联入口。「从配图选择」展开可搜索的复选网格，网格在表单正文内另设滚动上限，短窗口依然可以滚到全部选项。「上传并关联」暂存本地图片，随特征一起保存。阅读与管理模式复用配图缩略图和大图预览，配图下的特征名可定位到对应正文或管理行。删除配图的确认列出受影响的特征。
- **墙上的卡片**（屏 14，`LoreWall`）：标签行是**特征名**（`◈` 前缀），不复读别名（别名已经在名字下面那行）；卡片底部虚线上一条 `N 特征 · M 配图`，整体采用 Editorial Studio 五级圆角令牌与克制发丝边框。
- **术语**：UI 一律 **特征**（不是"分面"）。i18n 里 `lore.facet.*` 的 key 名保留（磁盘 frontmatter 字段仍叫 `facet`），只有文案改了；三种模式的中文是 自动 / 常驻 / 手动。

#### v3 · 条目阅读模式（设计稿 03c 屏 1a–1f，`LoreReadView`）

条目详情的第二种看法（与三栏管理台并列，crumbBar 两态 segmented `阅读 | 管理`，快捷键 R，
全局偏好 `app:loreDetailMode` 缺席即阅读；编辑表单压在两种看法之上）。核心一句：**卡片放大成
墙上摊开的一张纸**——纸 820 × 内容量高、正文测量 660 · 16px/1.85（`md-body` 面，`--md-size`
归这块面）、硬阴影升一档 `--lore-card-shadow-xl`、**整墙滚动纸不自滚**；卡片的 22px 装订边放大成
纸左沿 30px（窄态回 22），分类退成纸顶 2px 色带 + 头像底色。

- **命中词**（名称 + 别名，命中任一即注入——这行是把「别名就是激活关键词」写明白的地方）：
  无框 chip，`--color-tag-bg` 底 + 2px `--color-sienna` 下划线——它是「会被命中的词」，画成划线的
  词而不是又一个盒子；别名与名称同形，数据上平权。词汇上叫**命中词**，与特征的「触发词」（keys，
  命中之后的二级开关）分开。
- **注入记号收进节头，不打断行文**：常驻＝28px **3px 实赭石**短线、自动＝**1px 实中性**
  （`--lore-neutral-line`）、手动＝**1px 点线中性**——三种线在两套主题里都不靠颜色深浅区分，靠
  **粗细与断续**；手动特征**绝不降透明**（作者点名才注入是机制，不是内容次等）。元数据是标题下
  一条 11px mono 细行，**恒可见**（hover 才出＝键盘与触屏读者永远读不到）；只有**编辑记号**
  （24×24、纸左页边 -38、真 `<button>` 常驻 tab 序列）按 hover / focus-visible 显形。
- **状态组使用骑缝组边**（9px 端头 + 1px 竖线 + 组头一条 mono 说明）。组内按优先级降序，正文里的实际状态在相应的写作位置判读。
- **只读不催**：缺口（`+ 补上这一面`）、「无描述—点击添加」这类催办一行不画；降级＝元信息行位置
  换一条 10px mono 注（下沿 1px dashed，分类色带/头像底换中性——分类色不再可信时不假装它还在）；
  空条目＝档案头 + 概要 + 一句邀请，纸短本身就是「还没写」。
- **词典条目**（`dict`）正文渲染成三栏词表（原文 mono 13 / 译文 Spectral 15 / 备注 italic 12
  faint；行分拣 `splitDictBody` 逐行喂 `parseDictBody`，解析不了的行按原样 markdown 落词表下方）。
- **页边目录** ≥1300 容器宽出现在纸右 200px（sticky；刻度＝面 8×1 中性 / 当前 14×3 赭石，缩进一级
  ＝节，只展开当前面的子条目）；**≥1400** 图库 3 列，且特征的 mono 边注**推成真边注**：同一串文字
  按 · 拆行、落在纸右沿外 120px 栏（border-left 细线，`.metaSide`，显隐全在 CSS）——目录不随宽度
  跳边、恒在更外侧右边（1f-1 与 1d-2 的矛盾裁决记在 brief 出入表 #1）；≤900 纸贴满、padding 收窄、
  图库 1 列、编辑记号隐藏。纸宽只有 820 与「贴满」两种，中间不做无级伸缩——行长一跑出 660 的舒适
  区全部判断都不成立。
- **改完回原位的淡染**：`FacetEditModal.onSaved` / 编辑表单保存后，被改那节播一次
  `--color-accent-tint` → 透明 320ms（延迟 160ms 让位收场动画）。**档案头大图**：`index.md` 可选
  `cover:` 字段（同 dict/collections 的缺席不写行纪律），入口是 lightbox 里的「设为档案头图」，
  缺省仍取第一个配图组的第一张。
- 与设计稿的出入（配图描述记号缓做等）记录在
  [`lore-browse-mode-ui-brief.md`](../feature/lore/lore-browse-mode-ui-brief.md) 的实现记录。

#### 集合 · 装订语汇（设计稿屏 24–31 及墙面迭代）

知识库有**两根正交的轴**（数据侧见 [`lore-collection-plan.md`](../feature/lore/lore-collection-plan.md)）。
这一套的全部前提是一句话：**分类用颜色，集合用装订**。分类六色（`catColor.ts`）已经占满
了墙面，还兼着头像底色与候选徽标，集合再引入一套彩色，两套颜色会在同一张卡片上互相打架。
所以归属由**2px 左边细标签、翻面、骑缝双线**来说，一律中性色阶——`--lore-bind-*` /
`--lore-flip-*` / `--lore-neutral-line`，逐个 token 在 `tokens.css`。

- **双专职下拉菜单**（`CollectionMenu` 与 `ScopeMenu`）：筛选行右侧「集合筛选」与「AI 取材范围」统一 `28px` 实线触发器与主题外壳（`--color-bg-surface` / `--color-border-strong` / `--shadow-lg` / `dropIn`），点开各自专注的单列列表：集合菜单单选即切并关闭，悬停时计数原地淡出换显 `⋯`（无错位、无抖动），「未归集」吸底固定，脚栏按需展开就地新建；AI 取材菜单专注于多选并集勾选。不设常驻左侧栏。
- **卡片上的集合归属**：卡片底部虚线下方横向展示最多 2 个中性 `2px` 左边细标签（超出以 `+N` 折起，完整名进 `title`）；**未归集不渲染占位**。阅读模式（`LoreReadView`）保留纸左沿装订边。
- **围栏 ≠ 筛选，这条分界写在形制上**：筛选让卡片消失（`.filters` 的分类 chips、集合面板左列），围栏让卡片**翻面**（`.flip`：`--lore-flip-bg` + 虚线边，只剩名字与所属集合），并在顶部显示一条紧凑的 `3px double` 单行骑缝带（`.band`，包含「只看范围内」快捷切换）。**不要**把 `3px double` 借给普通筛选：它是「AI 的视野变了」的唯一记号。
- **围栏不是错误态**：没有红、没有警告黄。翻面的卡仍可点开、可编辑、可搜索，文案说的是事实（「AI 看不见」），不是警告。
- **置顶越栏**是围栏外唯一保持正面的卡片：赭石描边 + `◆ 你已置顶` 徽标 + mono「显式指定 · 越栏生效」。它不是漏网，是规则本身（显式 > 围栏）。
- **多选悬浮条**：选中条目后卡片墙底部居中浮出操作条（`floatingBar`），合并「集合 ▾」（三态批处理：勾＝全归入、空＝全移出、短横＝保持现状）、「移到分类 ▾」、「导出」与「删除」；非手动开启多选时，取消到 0 条自动退出。
- **分类 chips**：墙上分类 chips 保持 `3px` 左边，数量随当前集合筛选动态联动。
- **退化**：集合 > 6 时面板顶部出搜索过滤框并直接滚动列表。墙面不按集合分区。

#### 类型系统 · 槽位分段与降级（设计稿屏 19–23）

分类可以带一份**类型 schema**（特征槽位 + 配图槽位，数据侧见
[`lore-entry-type-plan.md`](../feature/lore/lore-entry-type-plan.md)）。这五屏的共同前提写在屏 19 自己的
说明里：**面只是归类与提示，注入仍由每条特征自定**。所以这一整套语汇里没有一处颜色表示
「错误」——没有红、没有警告黄，缺口是邀请，降级是陈述。

- **分段基线**：段首是一条基线 `名字 · mono 计数 · 细线 · ＋`（`.slotHead`）。`＋` 直接
  开「新建特征」并预选这一面。未归类段用同一条基线，但名字压到 `--color-text-faint`
  且**没有 ＋**：它不是类型的一部分，往里"新建"没有意义。
- **状态组盒子留在面内**。一个组的特征分属不同面时，整盒归第一条所在的面，方便作者并排查看所有成员。
- **缺口 = 虚线一行**（`.slotGap`）：面名 + 槽位自己的 hint + 「+ 补上这一面」。只画
  `expected` 的空面；非 expected 的空面**一行都不画**，清单在左栏的 mono 小结里
  （`.coverageNote`，且只在真的缺东西时出现）。
- **类型行**（`.typeLine`，屏 19）：`类型 novel/人物 · 6 特征面 · 3 配图组`。用能力包
  **id** 而不是它的标签——包 id 是作者在设置、profile.json 里到处见到的那个短词，而标签
  （「小说」）挨着分类名读起来像体裁。
- **降级条**（`.degradedBar`，屏 23）：灰点 + 斜体一句 + 「启用 <包>」次级按钮，压在三栏
  之上。只在**孤儿分类**（无启用包声明、但某个未启用的包声明了它）时出现——分类本来就
  没有 schema（用户自建、`custom`）时什么都不显示，因为什么都没丢。中栏退回平铺列表，
  说明改成「平铺列表 · 每条的注入方式、触发词、状态组照常生效」。
- **预填只在新建**（屏 21）：选中槽位后，仍处中性值的字段按槽位默认值预填，并挂一枚
  diff 绿的「预填」徽标（`.prefillBadge`，与 AI 新增内容同一套 `--lore-add-*`）；作者一
  改动，徽标即消失——那一刻起值归作者。切换槽位时，**未被改动过的**预填值跟着换，已改过
  的不动。这条纪律的文字版就写在表单里那句「只在新建时预填，保存后归你，改动不会回写类型」。
- **配图分组**（屏 22）沿用同一条基线；已有图库靠**编辑描述时的槽位 chips** 归类（设计稿
  只画了每段的 ＋，那只能给新图分组，旧图库会永远卡在未归类）。
- **多图槽位不用 2 列小图网格**（屏 22 画过）——那个变体
  省掉了图片描述，而描述正是纯文本模型唯一能读到的东西，为省高度丢信息不值当；配图卡在
  所有段里保持同一种。

#### 分类操作与词典标准化（设计稿 03f 屏 1a–1g，`CategoryDeleteModal` / `CategoryMoveMenu` / `LoreDictNormalizeModal`）

- **两张并列出口卡，不是复选框**：删除分类的「搬走」和「留在原地退化成未声明」结果差得很远，复选框会让「没勾」也变成一个默认后果。卡 + 单选标记 + 默认不选 + 确认键禁用；降级到只剩一条出口时形制不变。选中卡＝赭石 tint（`--color-bg-tinted`）+ 左侧 3px 赭石竖条（画成 `inset` 阴影，宽度不跳）+ 4px 环的单选标记。「保留」的代价用正文的灰，不用任何警示色——它是合法的选择。
- **危险不用红**：不可逆的确认键是**深中性填色**——`--color-btn-neutral`（浅 `#5C5346` / 深 `#9A8E7A`）+ `--color-on-accent` 的字，悬停 `--color-btn-neutral-hover`。赭石是「这是你要的那个」，不能用来确认删除；眉题、计数句、出口卡已经把不可逆说了三遍，⚠ 不留。禁用退成 `--color-bg-inset` 底 + `--color-text-faint` 字，不靠 opacity。05f 屏 1l 的排版格式删除确认是同一形制。
- **移到分类 vs 归集清单**：两块板子颜色一模一样、并排出现在同一条动作条上，分辨它们的是「有没有确认键」——色点 · 点一下就搬 · 页脚常驻脚注（虚线上边），对 方框勾（含「部分」三态）· 攒一串 · 「应用」键。头部那句「当前：人物 3 · 地点 2」是数字，mono，紧贴标题；脚注那句是机制，10px，常驻。搬家过程留在浮层里（转圈 + 「搬到「术语」…」+ 3/5，整层禁手），失败只写一行，不弹窗。
- **「请核对」不是错误**：`--lore-check-bg` / `-line` / `-text`（浅 `#F8F2E2` / `#B08A3C` / `#8A6B2E`，深 `#2C2517` / `#C9A24A` / `#C9A24A`）——一枚 mono 眉签 + 2px 赭黄竖线 + 同色浅底，和「选中」的赭石分得开，也不喊叫。报数之外要**点出那几行**（行号 + 行底色 + 「原文里找不到」签 + 「只看这 N 条」），启发式挡不住所有幻觉，但作者的眼睛只需要落在那几行上。待核不禁用「应用」。
- **分工写在头部**：「搬运 · 不生成」是词典标准化和别的 AI 模态的本质区别（别的是生成，这个是搬运），所以是一枚眉签 + 一句话贴在副题下、2px 赭石竖线站住——不是通栏横幅，宽度跟着正文走。结果态默认按 03c 屏 1e 的三栏词表**预览**（就是应用后条目里会看到的形制），编辑切回原文 textarea，两态共用一段草稿。
- 禁用的右键项写「为什么禁用、去哪儿解」：`ContextMenu` 的 `hint` 是标签下一行 mono 小字（「来自能力包 · 到设置 → 工作台关掉整包」）。
- **分类说明的摘要行**（设计稿 01b TURN 2 屏 2e-2）：筛到某分类时 chip 行下一行——13px `NotebookText`（`--color-text-faint`）+ 12px/1.55 衬线 `--color-text-muted` 正文单行省略（宽度封顶 520px）+ 右端 10px sans faint「右键分类可更新」。它是**只读的一行字，不是控件**：没有 hover 态、没有点击，入口仍是分类 chip 的右键，那句尾注就是指回去的路标。「全部」不显示；没有说明时这一行**不渲染**，不留空高——空态不是「暂无说明」的占位，是没有这一行。

#### v2 · AI 流程与进度指示（设计稿屏 08–13/17/18）

知识库的 AI 流程共用屏 17「AI 执行进度 · 思维链」给出的**统一进度词汇**，三个积木（`src/components/lore/ai/LoreRunProgress.tsx`）：

- **状态行 `RunStatusLine`**：12px 转圈（`--color-border` 圈 + sienna 顶弧）或 6px 绿点 + 斜体衬线「生成中/完成」+ mono `Ns · X tok`。六个流的节首都用它；完成态保留耗时与 token 数。运行状态的圆（转圈、步骤圆点、绿点）与 AI 面板的 status dot 同属"已批准的圆"清单——其余一律方角。
- **步骤列 `LoreRunSteps`**：**语义步骤**（读取 → 起草 → 交给你确认），不是工具调用回放——16px 圆标（✓ 实底绿 / sienna 描边脉冲 / 灰描边半透明）+ 1×8px 连接线 + 右侧 mono 注记。固定三段、首段即完成是有意的：单发流没有中途信号，步骤列的价值是告诉作者"现在卡在哪一段、最后一段要他出手"。
- **思考过程 `ThinkingPanel`**：`--color-bg-stream` 折叠带，头行 `思考过程 · 实时流式 · 不入库`；正文斜体衬线 12px/1.8、顶部渐隐、闪烁光标，流式时自动展开+跟滚，结束自动收起（作者手动切换后以作者为准）。**不入库**是承诺：reasoning 只进这块面板，不进任何文件。
- **分工**：走 agent 工具环的两个流（更新条目、特征 AI 助手）的步骤+思考过程仍由 `AgentLog` 承担（工具粒度更细），只补状态行；三个流（提取 / 拆分整理 / 主条目补全）用全套。拆分整理跑在工具环上（一次 `split_facet` 提交一条特征，见 `lib/agent/splitTools.ts`），但仍留在这一档：作者要看的是"拆到第几条了"，不是工具调用回放——所以第二段步骤的 mono 注记挂**已提交的条数**（`概述已提交 · 已提交 3 个特征`），这也是唯一能让中途停止的运行说清自己留下了什么的地方。数据源：`generateLore`/`splitLore` 跑在 runtime 上，reasoning 与 token 总量来自穿透出去的 `onEvent`；结构化流用 `runStructuredTask.onReasoning`，token 是 `estimateTextTokens` 估算。
- **术语**：主条目的那句话统一叫 **概要**（屏 15 v3 把「摘要·命中即注入」改成了「概要·命中即注入」；`summary` 字段名与 i18n key 不动）。拆分保留段叫 **正文概述**（屏 11 原文）。
- **模型选择在 footer，不在 header**（设计稿 v4 给屏 08/09/11/12/13/18 补画）：六个 lore AI 模态的模型选择统一是 footer 左端的 `ModelPicker`（`lore/ai/ModelPicker.tsx`）——「模型」灰签 + 触发器 + 1px 竖分隔线。触发器与菜单是 **AI 助手同一个 `ModelSelector`**（`components/ai/ModelSelector.tsx` 的受控模式）：搜索、常用/本地/长上下文筛选、按供应商分组、上下文窗口徽标、状态点，一套语汇两处生效；paper 变体给纸面 footer 常显描边 + `min-width 240px / max-width 380px`，`openUp` 向上展开（屏 10 的上拉形态）。**受控实例不碰全局**：本地 modelId 初始取全局 activeModelId，改动不写回（写回的话，一次任务换模型会波及整个应用）；菜单脚注就是「默认跟随全局设置」，⌘M 与 管理供应商 只属于助手头部的全局实例（模态里跳设置会落在遮罩底下）。生成配图的 footer 签叫**出图模型**；提示词模型留在 header（设计稿没画它，但哪一个在起草提示词必须可见）。运行中 `RunStatusLine` 可挂 `model` 小灰签（屏 17 运行头的 `Claude Sonnet 4.5` chip），完成态不重复显示。
- 页脚模型菜单通过 portal 渲染在弹窗面板外，避免被短弹窗裁切。菜单沿触发按钮向上展开，按视口限制高度，由列表承担滚动，搜索和筛选保持可见。Esc 先由输入法处理组字，再依次关闭菜单和弹窗。弹窗打开时，模型选择快捷键不会把焦点移到后面的抽屉。
- **footer 的让位顺序：斜体说明先换行 → 模型选择器再收窄 → 按钮永不动**。footer 是一条 flex 行：左组（选择器 + 说明）`flex:1 1 auto; min-width:0`，说明 `min-width:0` 吃掉全部压缩，`.picker` `flex-shrink:0`（所以选择器在合法窗口里始终是设计稿的 240 宽，`.triggerPaper` 的 `min-width:168px` 只是更窄宿主的地板），右组 `flex-shrink:0` + 每枚按钮 `white-space:nowrap`。**按钮不让**的理由很具体：中文标签一旦被压到字宽以下会*逐字折行*成「取 消 / 停 止」，那是这条 strip 唯一不能出的错。共用外壳 `.panel` 宽 **760**（`LoreMetaImproveModal`/`FacetAiAssistantModal` 借它，生成配图同宽）：680 时说明要折三行。窗口 `minWidth` 是 900，760 的面板在任何合法尺寸下都放得下。`FacetEditModal` 守同一条纪律。

### 文件面板设计语言 (Files panel — `components/layout/FileTree*`, `ProjectRow`)

设计稿 01b。整块面板由**一条主干决定**推出来：**把「选中」交给几何，把赭石留给唯一那一个。**

- **三个互不占用的通道，组合不需要额外规则**：**A 底色** —— 悬停 `--color-bg-elevated`（中性），
  当前打开 `--color-accent-tint`，悬停在打开的那一行上 `--color-accent-tint-strong`；
  **B 左槽** —— `box-shadow: inset 3px 0 0 var(--color-accent)` ＝在选区里；
  **C 字重** —— 被点过（选中或打开）就是 500 + `--color-text-primary`。叠加即可，⑤⑦⑧ 三种组合不另写。
- **这里推翻了「选中用赭石 tint」那一条**，而且只在这里推翻：这个面板的选区可以有 20 行，
  「当前打开」只有 1 行 —— 把 tint 给 20 行，那 1 行就没有东西可用了。左槽贴容器**最左边缘**、
  不受缩进影响，于是相邻的选中行连成一条不断的长条：⇧ 拉出的 12 行读作**一段范围**，
  ⌘ 点出的碎选区在断开处告诉作者哪里没选上。整棵树永远只有**一块**有色的底。
- **行里没有任何 hover 才出现的元素。** hover 只改一个 `background-color`：几百行全量渲染
  （无虚拟滚动）下，这是唯一一次也不触发重排的写法。行上也不放「新建文件/新建文件夹」
  按钮，右列的篇数因此不用给它们让位。
- **右列一列两义**：分组＝其下任意深度的 `.md` 篇数（10px mono），文档＝大写后缀标签
  （9.5px，`.md` 除外——它的后缀已经从名字里吃掉了）。`assets/<组>` 显示「插图」，而它的文档
  被改名后换成一枚 10px `alert-triangle`（`--color-text-muted`，**不是 danger**：没有东西正在坏
  掉，只是链接指不到了）。作者自己的、**只装图片**的目录显示「图片」，与「插图」共用同一枚 `Images`：两者说的是同一件事，区别落在那个词上——**插图绑着一份文档、有修复动作，图片就是个目录**。三种情况都是「这一列被一个固定词占掉」，不是第三义；改成数图片张数才是。判据全在 `lib/fs/rowMeta.ts`，一次树遍历，不读文件、不测量（图片目录因此取「全部是图片」而不是「大部分是」）。
- **文件种类不给颜色**，只给图标与两级灰：能写能读的（`.md/.txt/.html`）用 `--color-text-secondary`，
  躺在目录里的（导入原件 / 图片 / `assets/` / 图片目录）用 `--color-text-muted`。分组图标**实心**
  （`fill-opacity: .2` 的 currentColor）、文档描边 —— 容器与叶子的区别交给填充，不交给色相；
  不用琥珀色文件夹，它会成为事实上的第二强调色。
- **密度分档一律是 `@container`**，并且**必须写在 CSS 文件末尾**：容器查询不改变特异性，
  `@container` 里的 `.x{display:none}` 与后面基础规则里的 `.x{display:flex}` 打平，由源码顺序
  决定胜负（实测过：窄档右列照常显示，而同一个块里另一条却生效了，因为那条基础规则没写
  `display`）。断点比侧栏宽度**减 1**：侧栏的 1px 右边框算在它自己的宽度里。
  档位：<220 缩进 8px/级 + 撤掉右列与节标题 · <200 行高 26 + 按钮 20 · <180 名字 12.5 + gap 5 ·
  <360 导入/刷新退回 ⋯ · ≥400 缩进 16px/级 + 右列固定 40px。**换得了版式换不了字**：
  脚线的两种拼法都渲染，让 CSS 藏掉一种。
- **缩进第 5 层起封顶 4px/级**（`calc` + `min()/max()` 吃一个 `--depth` 变量）：七层 ×12px ＝ 84px
  会把名字挤没，而那个深度上缩进只需要说「比上一行更靠右」。
- **一套记号语言，四条规则**：正要离开＝内容 `opacity .45`（拖拽源与「已剪切」**共用**，
  它们是同一件事）**而左槽保持满不透明**，它是「这些是同一批」唯一的连续线索；将要接收＝
  `inset 0 0 0 1px accent` + tint（行与整个树容器同一个写法，只是尺度不同）；跟着光标＝赭石实底
  徽标「N 项」，⌥ 复制时前面加 ＋；正在计时＝目标分组的 chevron 在 700ms 里 `fill-opacity` 0→.35
  （自动展开的进度条，只占 14px；reduced-motion 下直接实心）。**没有行间插入线，这是有意的**：
  树的顺序是文件名排序，插入线会承诺一个放手后不成立的位置感。
- **确认条就地展开，不弹模态**：折叠后的「已折叠 N 个分组 · 选区缩为 N 项」贴在工具行下方
  （accent-tint + `inset 2px` 赭石左边线，4 秒或下一次点击树后消失，只有 opacity 过渡）；
  删除的确认条长在**选区最后一行的下面**，那里正是作者刚操作的地方，而上面那几条赭石竖条
  就是「删哪几个」的清单，文案因此只说数量。**同一套版式有两个语气**，只换那根 `inset 2px`
  竖条和底色：危险（删除，`--color-danger-*`）与警告（修复失配的 `assets/` 分组，
  `--color-warning-*` + 一排候选文档 chip）—— 修补不是销毁，用红色说它会让作者以为要丢东西。
- **脚线 22px 常驻，三件事共用、永不叠加**：三个计数 / 剪贴板（赭石底，剪切与复制的唯一区别
  是行变不变淡）/「定位当前文档」。顶部省下的 154px 换这 22px。第三件事认**两种**看不见：
  被折叠掉（一次集合查询）和滚出视野（**只给当前那一行**挂一个 `IntersectionObserver`，
  root 是滚动容器）—— 「不按行测量」这条性能保证约束的是**遍历**，一行的观察者不是遍历。
- **工具栏按钮不淡出，只降对比**：静息 `--color-text-faint` → 面板 hover 整排走到
  `--color-text-muted` → 单个 hover 转赭石。淡出到 0 会让作者每次都要先「唤醒」它。
  「全部折叠」按下后**留在实底赭石态**（图标翻成 `ChevronsUpDown`）—— 那个持续存在的态就是
  「再点一次＝全部展开」的说明，反向动作因此在同一个位置、同一个手指。唯一的禁用条件是
  「树里没有任何分组」（`opacity .4`、无 hover、**不给 tooltip**）。

### 全局搜索 (⌘K — `components/command/CommandPalette*`)

设计稿 01d。主干一句：**让组头先说「↵ 会把你带到哪」**——同一个词命中文档和条目时，不给两类不同的颜色
（赭石已经给了当前项），靠三条既有通道叠加：① 组头右端 9.5 mono faint 写目的地（↵ 编辑器 / ↵ 知识库 /
↵ 第 N 行）；② 行的左端形状——文档是 16px 描边图标 + 10.5 mono 路径（两级灰同文件面板），条目是 24px
分类色块（有头像用图，否则分类色 18% 底 + 1px 边 + 首字，色来自 `catColor.ts`）+ 11 serif italic 副行；
③ 当前项的动词（打开 / 前往条目 / 跳到第 N 行），脚线的 ↵ 那一格跟着变。

- 面板 660 · 顶 14vh · `--color-bg-surface` + `--color-border-strong` + `--shadow-xl`，**零动画**（只有 80ms 遮罩淡入）。
  输入行 52，组头 10/18/4，文档行 8/18、条目行 7/18、正文行 6/18、AI 行 9/18，脚线 30。
- **作用域是 chip，不是前缀**：输入行右端四枚（全部 / 文档 / 条目 / 正文），Tab 轮换，档位组同一语法
  （idle `--color-text-dim` + `--color-border-panel` · hover `--color-bg-elevated` · 选中 `--color-accent-text` /
  `--color-bg-selected` / 赭石边）。AI 不占 chip——它不是可搜的集合，是对词的动作，两行永远压底。
- 顺序 文档 → 条目 → 正文 → AI；正文只搜当前这一篇，所以放第三且组头点名篇名。「全部」档上限 6/5/4，
  超出写一行 mono 事实「还有 N 篇 · Tab 切到「文档」」（Tab 赭石），不写「更多…」按钮；单档时组头消失（正文档例外）。
- 右列只放一样：后缀 / 已打开 / ⌘↵，当前项时被动作提示替换。命中片段 `--color-mention-bg` 底 + 赭石字，名字与路径都可高亮。
- 空查询 = 本会话「最近去过」混排 8 行，不标类型（行的形状已经说了）；没打开项目 = 最近项目选择器。
  无命中的空句 12.5 serif italic 居中，单档时第二行报别的档里有多少、可点＝切档。

### AI 面板设计语言 (AI surfaces — `src/components/ai/**`)

“本次注入条目”的未注入特征按实际原因分行显示：未命中关键词、仅手动、已在上下文、超出预算。不能统称预算不足：激活条件与预算是两道独立判断，预算有余也不应自动填入未激活的特征。

“指定条目”提供“全部 / 已勾选（数量）”切换，数量按仍有效的条目去重（含只勾选特征的条目）。切到已勾选时清空搜索，列出范围外的置顶并直接展示已勾选特征，允许逐项取消；不按取材范围隐藏，因为此处要让作者发现以前保留的显式指定。筛选仅影响列表，不改变注入规则。

The AI drawer and every surface it spawns (panels, cards, modals, the inline bubble) follow a scoped **manuscript-ink** dialect of the system, transcribed from the AI-panel mockup in the claude.ai/design project ("Simple AI Writer UI redesign" → `02 AI 面板`). The dark rendition is the binding reference; light values are paper equivalents derived from the same project's paper screens. Everything below is implemented as tokens in `tokens.css` under the `AI 面板设计语言` comment in each theme block.

**Why a dialect**: the panel used to stack card-in-card-in-input (three nested borders); the redesign expresses hierarchy with **background depth + 1px hairlines** instead, so the drawer reads as part of the manuscript rather than as a foreign toolbox.

- **Zero radius** — no `border-radius` anywhere under `src/components/ai/` (and it leaks into AgentLog's two lore-modal consumers). The only rounds are tiny status dots (`border-radius: 50%`) and spinners. (Zero radius is the global rule — see 令牌速查 above.)
- **Surface ladder** (per theme): `--color-bg-stream` (run column, tool lists) → `--color-bg-inset` (headers, footers, inputs, card interiors) → `--color-bg-base` (drawer body) → `--color-bg-raised` (user bubble, send stamp) → `--color-bg-selected` / `--color-bg-accent-wash` (selected 档位 / active chips).
- **Composer send/stop slot (1b/2d 输入框两态)**: one 34px block, three looks — ready = solid `--color-sienna` + `--color-on-accent` ↑ arrow (14px, stroke 2.2); empty = the same block muted (`--color-bg-raised` + `--color-text-hint` arrow, 置灰 not hidden); running = the raised block framed in `--color-border-accent` holding the 11px sienna square — **the ink square means stop, not send** (2d reversed the original TURN-1 stamp-as-send). While running: the composer frame also turns `--color-border-accent` (outranking focus sienna), the footer leads with three 4px squares (`--color-border-accent`/`--color-accent-mid`/`--color-sienna`) + mono `正在生成 · mm:ss` in `--color-accent-mid`, the kbd hint becomes `Esc 停止`, and Enter queues the draft to send when the run settles (manual stop clears the queue). Muted states keep a `--color-border-input` hairline the mockup doesn't show: on paper `--color-bg-raised` is nearly the composer's own bg, and a frameless block vanishes.
- **Ochre ramp** (accent steps, light→deep): `--color-accent-text` → `--color-sienna` → `--color-accent-mid` → `--color-accent-deep` → `--color-border-accent`. `--color-accent-mid` (#B3764A) is the mockup's shared mid tone — 注入条目/摘要 bar segments, the 正在生成 note — and is **the same hex in both themes** on purpose: on paper it lands within 2 units of the exact midpoint of `--color-sienna`↔`--color-border-accent`, so it is already the middle step there. Mind that in the light theme `--color-accent-deep` collapses onto `--color-sienna` (both #A0522D), so it cannot serve as a *distinct step* from sienna — reach for `--color-accent-mid` when a ramp has to stay legible as steps in both themes.
- **One frame border max** — a component gets at most one `--color-border-panel` frame; interior grouping uses `--color-hairline` rules + 10px uppercase `--color-text-label` section headers (`letter-spacing .18–.24em`). Section head pattern: label + `flex:1` hairline + right-aligned mono metric.
- **No colored left-border cards.** Documented exceptions (semantic marks, not chrome): ConsistencyCheck severity bars (3px), the 2px `--color-border-accent` selection bar on `.targetCard` / chat quote cards, and error boxes' 2px `--color-error-node` rule.
- **Three-font roles**: Spectral (`--font-serif`) for generated/user prose at `--font-size-reading` 15px/1.85 (`--color-text-prose`), titles, task-segment and lore-entity names; Inter Tight (`--font-sans`) for UI labels 11–13px; JetBrains Mono (`--font-mono`) for **every** number, token count, timestamp, model id, cost, kbd hint and file path — no exceptions.
- **档位组 (mono pill group)**: idle `--color-text-dim` + `--color-border-panel`; selected `--color-accent-text` on `--color-bg-selected` with a sienna border (or, in the task segmented control, `inset 0 -2px 0 var(--color-sienna)` — the tab language). A whole group that the current model doesn't support gets `opacity: .38` plus an explanation line, never `display:none`.
- **Chip taxonomy**: active = `--color-bg-accent-wash` + `--color-border-accent` + `--color-accent-text`; neutral = `--color-border-muted` + `--color-text-soft`; excluded/unconfigured = **dashed** `--color-border-muted` + `--color-text-hint` (absence, not error — no strikethrough); sub-agent-ok = `--color-success-text` + `--color-success-border`.
- **Button tiers**: solid sienna + `--color-on-accent` / outline `--color-border-emphasis` + text-primary / outline `--color-border-muted` + text-soft.
- **Checkboxes**: 13px `appearance:none` squares — sienna-filled with an ink check when on, `--color-border-emphasis` outline when off.
- **Timeline (execution log, flat)**: 1px `--color-border-panel` spine, 9px **square** nodes — pending is a `--color-border-muted` outline; completion fills `--color-success` and carries a 7px `--color-on-accent` check (the checkbox glyph sized down — completion shares TaskPanel's progress semantics, not the accent, and reads at a glance against the sienna spinner and the error red); failures fill `--color-error-node` solid with no glyph. The error detail box (`--color-error-surface` + 2px node rule) reads as that node's detail, and an error is stated **once**, on the timeline. Chat turns anchor on 7px squares (settled = sienna, live = `--color-border-accent`).
- **Diff**: mono 12/1.8, del `--color-diff-del-text/-bg`, add `--color-diff-add-text/-bg`.
- **Allocation bars**: context-allocation 10px trough (`--color-bg-inset`, 2px padding + 2px gaps); chat memory bar 6px on `--color-bar-track`; free space is always a visible track segment, and legends use 7px square swatches + mono values.
- **Chat context ring (2026-11-04)**: 对话助手以 20px 分段圆环（32px 点击区域）放在片段右侧，间距 8px；普通和等待审批底栏都可查看。原输入区顶部条移除。圆环与详情条按下述颜色顺序显示，以输入上限为分母；超限满环但读数保留真实比例，未知窗口用问号虚环。告警只强化外框，不覆盖分段颜色。320px 方角详情通过 portal 优先向上，空间不足限高滚动，展示全部分类、自动归纳状态及 Compact 操作。Esc 只关浮层并归还焦点，归纳中禁用操作，错误纯文本折叠展示。扮演页复用同一入口，首轮前为下界预估与未知检索纹样，旧 ContextBar 的最后一个调用方迁移后删除该组件。见 [context-ring-design.md](../feature/agent/context-ring-design.md)。
- **Context segment palette (2c)**: in bar order — 系统+工具 `--color-text-dim` · 摘要 `--color-accent-mid` · 种子 `--color-border-accent` · 注入条目 `--color-success` · 对话 `--color-sienna` · 空余 = the bare track. The two ochres are **steps of the ramp read left to right**: 摘要 takes the mid step and 种子 the deepest, matching 2c's own segment and legend hexes (#B3764A / #6B4B2E) and its explainer line, which draws the 摘要 marker in #B3764A. Bound by **token, not hex** — so on paper, where `--color-border-accent` is #C9966A, 种子 lands *lighter* than 摘要 rather than darker. That inversion is the paper palette doing its job (a dark-theme deep tone is a paper light tone); what has to hold in both themes is that the three ochres stay three separable steps, and they do — closest pair ΔE 12.6 on paper, 13.1 in the dark. Nothing in the bar keys off the AiPanel allocation bar's `--color-alloc-*` family; the two bars are separate mockups.
- **Chat memory bar warning state (2c)**: the warning keys on **crossing the compaction mark** (`willCompact`, 70% of the input ceiling — `COMPACT_TRIGGER`), *not* on the bar being packed full — the mark the bar itself draws *is* the trigger, and warning only at 100% let the bar stand past its own line while looking calm. Warned: frame `--color-warning`, conversation segment recolors to `--color-error-node` (that is the part compaction will fold), used-count recolors to `--color-error-text-strong`. The 归纳 explainer line renders only with the legend open while warned — permanent chrome above the input costs message space on every session. Known softness: in the light theme `--color-warning` shares its hex with the 种子 segment (`--color-border-accent`, both #C9966A) — accepted for now rather than minting a token for one state.
- **执行日志 truncation & round-cap rows (2a)**: the 已截断 badge is driven by the runtime's `argsTruncated`/`resultTruncated` flags recorded at the slice site (`ToolStep`); the length heuristic survives only as the fallback for sessions persisted before the flags — it mis-fires on pretty-printed args, which is why it stopped being the primary. `round-limit` rows render as a standalone muted line closing band ② (after the round accordion), never inside a round body: the event happens *between* rounds and punctuates the accordion as a whole. `context-compacted` rows deliberately stay inside the round they preceded — the mockup shows 已归纳 as a row within a round body, and which round it sits in is simply when compaction fired.
- **Sent-message references (2b)**: `@[名称]` tokens in a sent user bubble render in the ref-chip accent (`--color-accent-text`) via `lib/agent/mentionText.splitMentions` — the bubble is the record of the composition the chips described. The token's one definition is `mentionText.mentionToken`: `@[` + a newline-free label + `]`, where brackets inside the label pair up (a paired `潮汐[旧]` stays as it is; a lone one, or a `[` straight after an `@`, is written full-width — so a label never holds `@[`), and readers count bracket depth to find the closing `]`, giving up at a newline or a nested `@[` (that is a new token, and the `@[` before it was typed by the author); an unclosed, cut-off or empty token stays plain text. The chat composer's mention picker anchors **above** the input (`preferAbove` — the composer sits at the panel's bottom edge); lore modals keep below-first.
- **`@` 选择器的作用域 (02i)**: 列表顶上一行 chip——「全部」恒在，其余按候选里有什么画：有条目才有「条目」、有文件就有「文档」（只有图也留着，chip 行不因有没有图变形）、有图才有「图片」——**档位组同一语法**（idle `--color-text-dim` + `--color-border-panel` · hover `--color-bg-elevated` · 选中 `--color-accent-text` / `--color-bg-selected` / 赭石边），固定在列表顶上（行在它下面单独滚，240px），右端 faint mono「Tab 切档」。Tab / Shift+Tab 切档（从空档按 Tab 跳过同样空的档，事实行说的「Tab 切过去」才是一下），**只有 Enter 选中**（Tab 从前也选中；改义与 ⌘K 对齐）；英文下 chip 是首字母大写的复数（All / Entries / Documents / Images），事实行里是小写复数；每次 `@` 新开回到「全部」，不跨次记忆——⌘K 记档是因为它一次只开一回。**空档不消失**：chip 行留着，下面一行 10.5px mono 事实「条目里没有「夜航」· 文档里有 1 篇 · Tab 切过去」（数字 `--color-text-primary`、Tab 赭石），全为 0 写「没有匹配」，此时 Enter 不再被吞（哪儿都没命中的 `@` 多半只是个 `@`）。文档行多一行 10px mono 分组路径副行，靠别名命中的条目副行是那个别名；命中片段名字与副行都可高亮（`--color-mention-bg` 底 + 赭石字，同 ⌘K）。空查询按 条目 · 文档 · 图片 交错，不分段——十行分三段等于没分。设计与被否方案：`docs/feature/agent/mention-scope-ui-brief.md`。
- **写手署名 (12 · 写手 Writer)**: 一条回复是不是写手写的，答案不在回复**上**，在回复**左边那条槽**里 —— 13px 横刻度 (`--writer-tick`) 起头、1px 竖线 (`--writer-rule`) 贯下，**线的长度正好等于写手写的那段文字**：上不越过助手的执行日志，下不越过最后一个字。为此 `.assistantTurn` 的左槽从 8px 加宽到 **13px**（刻度的宽度就是这套记号的字号，收窄它等于裁掉它要承载的那个记号），7px 圆点在其中居中；写手那一块是**同一个网格的第二行**而不是 `.turnContent` 的子元素 —— 两者必须落在同一根槽列、并且左边缘完全对齐，嵌套进去必有一个会缩进。模型名只在会话**第一轮**常驻，之后靠悬停叫回来（悬停根是整条回复，因为左槽与正文是网格里的两个兄弟单元格，`:hover` 跨不过兄弟——而「悬停任意处」本来就是设计要的）。三个态：正常＝整条实线 · 降级＝顶端 16px 虚线（标的是**接缝**可疑，不是正文可疑）· 写手没跑＝**没有线**（缺席本身就是信号）。被否掉的两个做法记在 `WriterTurn.tsx` 顶部：徽章标不出边界，换底色/字色是隐形的第二强调色。
- **工单卡 (3a/3c)**: 只有**一层**展开，并且挂在交接行上、**不在执行日志里** —— 工单不是子代理的产出，它是这一轮的接缝（`logModel.roundRows` 把它从日志里滤掉）。卡上只有**两处衬线**：目标那一句和文风锚点的原文（它们本来就是给人读的话），其余全部等宽与无衬线 —— 衬线一断，读者就知道下面是清单，不是文章。空的整节**直接不渲染**：没有灰字占位、没有「无」，卡片从 6 节缩到 1 节，高度差本身就是信息。
- **写手不是第七个芯片 (5a/5b)**: 芯片行的每一个都是「这个能力可用」；写手是「从现在起每句话都由它写」——一定生效，且改变每一轮的成本和时长。它从方框里出来，变成**输入框上边那条分隔线本身**（`WriterStrip`，13px 刻度起头 + 发丝线贯通，与左槽是同一个记号系统：上边说「接下来谁写」，回复左边说「这段是谁写的」）。角色扮演面板既没有这条线也没有第七个芯片——那里不经过写手，而一个按下去没反应的开关比没有开关更糟。
- **代价写在三处，没有一处需要点掉 (2a)**: 输入框上那条线常驻「每轮 2 次请求」；单轮的耗时/token/金额只在**悬停**回复时出现；累计口径落在设置卡上。三处都是陈述，不是警告横幅。
- **写手跑不起来时不写正文 (1a 轮 4)**: 那一轮的 `turn.text` 保持为空，运行时**不往阅读列里塞应用文案**（这正是署名设计禁止的东西：一段没有任何模型写过的文字）。原因走 `handoff-done` 事件，界面渲染成一条 2px 左边框 + 「应用」标签的通知块，带「去设置」与「本次关掉写手」两个出口。
- **写入确认卡上的那一行 (7a)**: `ProposalBase.fromWriter` 为真时，卡片按钮行开头出现一句等宽小字「与上面读到的一字不差」。它成立的原因是几何的（字节从写手的流直接进提案，没有经过任何模型的输出），**哪天有模型转写了这段字，这个标记就必须摘掉**。
- **多个会话 (23 · 助手多会话)**: 会话没有身份，并排时靠「叫什么」和「现在怎样」区分。**标签条** 38px 夹在模式 tab 和对话区之间（`SessionTabs`，底 `--color-bg-tabstrip`——抽屉最暗的一条带，比头部还暗一档，当前标签才贴得出来；这个 token 只此一用）：当前标签底色＝对话区底色 + `inset 0 2px 0 var(--color-sienna)` 顶线 + 压掉下边发丝线，其它标签只有一根右侧发丝线；悬停灰底、选中赭石顶线，两者不同源。标签 120–220px，放不下的收进右端等宽「+N」；右端是花名册同款读数 `并发 ▮▮▯ 2 / 3 · 排队 1`。标签上只有记号、字、×——用量不上标签。**两种字**（`lib/agent/chatLabel`）：作者起的名衬线 500 亮一档；第一句话的截断 400 暗一档、前带开引号“；没有第一句的写「未命名」最淡一档、无引号。**三家记号**（`ChatMark`，一个色）：圆＝在跑（5px 实心脉动 / 空心环），方＝有结果（7px 实心未读 / 空心出错），两根 2×9 竖条＝停住等你；模式 tab 只挂最急的一个（竖条 > 方块 > 圆，竖条缩到 7px），当前标签不画未读方块。**历史下拉**三节：已打开（唯一用 `--color-accent-text` 写小标签的一节，行尾「切到 ›」；当前那一行＝左缘 2px 赭石竖条 + `--color-bg-selected`，名字**不**染色）/ 已固定 / 最近（脚注写规则）；没有「已命名」一节——命名体现在字上。行尾悬停三个图标 + 右键同一套；删除就地确认，「删除」赭石不用红；等作者那一栏是唯一用赭石字的等宽状态。**头部大字是会话名**不是产品名，四态就地（悬停铅笔 / 1px 赭石框编辑 / `n / 60` 计数到顶变赭石 / 空名「未命名会话」虚线底）。**等作者的那一段**：转录 55% 透明度往上退，卡片是这段对话里唯一带顶上 2px 赭石线的东西，输入框变成一句说明而不是灰掉。**新会话的芯片回到默认**：「+ 选区」是禁用的幽灵芯片，「自动批准 —」是虚线芯片（`AutoApproveChip absent`，只在对话助手）；排队卡＝槽里空心环 + 卡内转圈 + 有分隔线的「正在跑的」一行，与扮演同构。
- **助手输入区的四类控件 (02g · 屏 1c)**: 输入框上方那一行有四类本质不同的东西，四类各有一件衣服（改之前是十六个等大方框，见 `composer-chips-ui-brief.md`），**框内 / 框外**是最硬的一道边：**A 材料**（选区、@引用、+ 引用）有框、在左、唯一带 ×——它是「发出去就没了」的东西；**B 会话**（计划模式 + 「能力」）无框、在右、7px 方块或带 ▾ 的词，在输入框**外**；**C 模型**（思考档位）等宽 11px 带 ▾，在输入框**内**的页脚，浮层顶上写「写进模型行」——它是这里唯一不随会话走的值（同一个值在 `05c 模型编辑` 里）；**D 指示**（自动批准）同样在页脚、等宽、**不带 ▾**，因为它不是控件：授权在确认卡上给出，这里只能撤销。框外改的是这段对话，框内是「这条消息会怎么被送出去」。
- **收起可以，隐身不行 (02g · 屏 1c/1e)**: 六个子代理开关和 状态记忆 收进「能力」一个词，代价是一条硬规矩——任何一项处在非默认（本次停用、状态记忆开着）就在词后面**点名**，回到默认就消失；全默认时只写「能力 6」，有停用时写「能力 4/6 · 联网、PDF 已停」。没有悬停才出现的状态，数字**不能**代替名字。窄栏（960）下 B 整组作为一个单位掉到下一行并**仍靠右**（右对齐就是它的身份），名字宁可换行也不截断。这一行里**唯一允许截断的是 @引用芯片**（320px，中段省略、扩展名钉在右端不省，`middleEllipsis`）——那是标签，不是状态。计划模式留在「能力」外面，因为它是这一类里作者翻得最勤的一个。
- **等待态保住页脚 (02g · 屏 1g-4)**: 停在确认卡上时，输入框**不被替换成一条说明行**——框、页脚、停止方块全部留着，整体浅一档（`bg-elevated` 再降半档）。理由是「自动批准 —」现在住在页脚：作者按下上面那张卡的「本次都批准」，这个词立刻亮成「自动批准中」，而它必须在场才看得见这件事。B 类此时字还在但不响应点击（运行中改开关只影响下一轮，不值得在这里允诺），片段与思考一并浅掉——卡就压在一个明显停止收字的框上面。
- **会话执行权限**：标题行「会话权限」聚合临时授权；开启后按钮点名「代码开发」，对话顶部常驻可关闭状态带。菜单与确认框使用既有主题 token、直角与强调色文字，不硬编码浅/深配色。窄栏动作可换行，授权状态不可省略；确认时聚焦取消，退出恢复入口焦点。该开关影响后续命令，运行中仍可撤销。
- **Known deltas from the global rules**: the drawer is **opaque ink** (`--color-bg-base`), not glass — the hairline hierarchy would be muddied by blur; depth inside the panel comes from background steps and borders, with shadows only on true overlays (分层海拔 applies to overlays only here); TaskPanel's done-pips are success green (progress semantics), not accent tint.

### 提示词库 (Snippet library — the picker, the save menu, 设置 → Prompt)

Transcribed from 设计稿 `10 提示词库 Snippets`. Two halves that must not drift apart, plus one page that files them.

- **取用侧 = the model selector's structure, one for one.** Search row → filter chips → sectioned list → footer, at 520px wide / 480px max height, opening **upward** (it lives at the bottom of a full-height drawer). Row padding is 9/13 — the same as the `@` mention picker, deliberately. Colours are the existing families plus a small `--snip-*` set (`--snip-rule` · `--snip-row-hover` · `--snip-hit-bg` · `--snip-preview` · `--snip-shadow` · `--snip-menu-shadow`) defined in **both** theme blocks; light is not dark with a swapped ground (`#A9512B` rule, `#F3EBD9` hover, preview two tiers down, an upward *warm brown* shadow).
- **选中 ≠ 悬停, and both can be on screen at once.** The keyboard cursor is `inset 2px 0 0 var(--snip-rule)` and **fills nothing**; hover is a neutral `--snip-row-hover` fill and draws **no** rule. Tinting hover with the accent is exactly what makes the two unreadable together. The cursor row's left padding drops 15→13 so the rule eats the padding instead of shifting the text.
- **≤ 5 snippets: no search box, no chips, no section headers.** Three rows that still demand a search box is ceremony added to a list. The threshold is `SIMPLE_MAX` in `lib/ai/snippets.ts`.
- **Sections are groups, chips are a filter.** A snippet has **one** `group` (not tags) — that is what lets the picker reuse the section list without spending the chip row on the organising axis. `未分组` is an inbox, not a category: it renders last in the picker (one tier fainter), **first** in Settings, and is where every right-click save lands. `常用` = the five most recently used and is **not** de-duplicated against the group sections — a row appearing twice is cheaper than "the one I just used vanished".
- **保存侧 = the app's own context menu, carrying the clipboard.** The three composers are bare `<textarea>`s, so their right-click *is* the OS clipboard menu; replacing it obliges us to ship 剪切／复制／粘贴／全选 and hang 存为片段 under a divider. On a message bubble the list becomes what is possible there (no cut/paste; 全选 → 复制整条 → 引用到输入框). With no selection the item saves the **whole box** rather than greying out — only an empty box disables it, and the grey count on the right says which is about to happen.
- **命名 replaces the menu in place** — same coordinates, 320px, one field, name pre-filled from the body and pre-selected, ⏎ saves. No group picker at save time: the author's attention is on the sentence being written.
- **确认 is a hairline and a word, never a toast.** An accent `inset 0 -1px 0` under the snippet entry plus `+1 已存入「未分组」` (1.6s) or `已插入「名字」` (2.4s), both offering ⌘Z. It lives in `components/ai/snippetTrace.ts` — a module-level emitter rather than a store, because a fading timer has no business re-rendering every subscriber of the prompt list.
- **插入永远追加到末尾并换行** (`appendSnippet`), never following the caret and never touching the selection; the box keeps focus and scrolls to the end. And it **never sends** — a snippet is an opening the author completes.
- **`{{…}}` is literal text.** No substitution engine, no tab stops, no variable syntax: a 1px dashed underline and one tier brighter, enough to spot and little enough that it still reads as prose you can select and delete.
- **主题覆盖是有测试守着的**, because the failure mode is silent: `tokens.css` is five cascade layers (`tokens.scale` · `derive` · `scheme` · `theme` · `user`) and several section comments appear in more than one block, so a family appended next to "the" anchor can land in the wrong layer or the wrong scheme and override the values it was meant to complement. `themeContract.test.ts` pins the rules — a token is either on `:root` or in **both** `[data-scheme]` blocks (and both `[data-theme]` hand-tune blocks), scales stay theme-independent, and the snippet surfaces (plus the shared `ContextMenu` they borrow) contain **no** raw hex/rgba at all. After adding any `--x-*` family, also read it back in the running app per theme: `getComputedStyle(document.documentElement).getPropertyValue('--x-…')`. Screenshots do not show this.
- **设置 → Prompt is one page with two regions, not two tabs.** Tabs would set "my sticky notes" and "rewrite the instruction every call carries" side by side as peers. The library owns the page; overrides are a collapsed strip at the foot. "More dangerous" is built from five things and **no second colour**: position, the collapse, a box around the whole region, a grey band stating the consequence, a 2px accent bar on only the overridden entries, and a forced side-by-side of your version against the built-in default. The row dot is one of the app's sanctioned circles — filled = overridden, hollow = default.

### 模型编辑抽屉 (Model editor — 设置 → 渠道与模型 → 一条模型)

Transcribed from 设计稿 `19 模型编辑 Model Editor`; the brief and the landing record are in [`docs/feature/model-drawer-redesign-brief.md`](../feature/model-drawer-redesign-brief.md). Three rules, each with one visual word:

- **Fold by "has a value", never by importance.** 身份 → 计费 → 限额与实测 → 思考 → 能力声明 → 采样与前置提示词 (an image model swaps the middle four for 出图). A section with nothing set collapses to its eyebrow label plus a right-aligned line that says what *not* being set means (`未填 · 用量页记 $0`); a set section's folded line is its values in mono. Decided **once from the stored row** when the drawer opens (`initialOpen`), so clearing a field mid-edit never snaps the section shut. 身份 never folds; 添加模型 also opens 计费. 「展开全部」 is for the relay author's first pass.
- **Dashed = nothing sent.** The invariant every relay depends on is that an unset field sends nothing, so "unset" must not look like "set to 0". One 1px dashed edge everywhere it applies: an empty input (`.unset`), a *selected* 自动 / 跟随默认 / 普通模型 chip (`.chipAuto` — hollow, dashed, ink text; solid accent is reserved for a value the author chose to send, 「关闭」 included), an off toggle (`.toggleUnset`), a folded empty section (`.dashMark`, 7px) and the empty 「将发送」 line (same square). Temperature is the test case: empty = dashed + 「不发」 placeholder, `0` = solid + a mono 「确定性」 tag.
- **Only what is below the clicked control moves.** Sections, conditional fields and 「为什么」 blocks all open by `grid-template-rows 0fr ↔ 1fr`, 200ms `var(--ease-settle)`, opacity 160ms, same curve both ways; no horizontal motion, no scale; chips swap in place with no enter/exit. Folded content also gets `visibility: hidden` (after the 200ms) so it cannot take focus.

Context and maximum output share a responsive `Slider` with 4K increments, clickable common-size labels aligned below their ticks, and a linked K/M-aware text input beside the track. The track uses log₂ spacing; the input wraps below on narrow layouts to keep tick labels readable. Manual counts stay exact, empty values keep the dashed default state, and invalid text shows a localized hint and disables saving.

Two lines with a fixed shape:
- **Measured vs typed.** Under 上下文 / 最大输出: green dot + 「实测 {date}」 while the value equals what the probe wrote (`Model.probedContextSize` / `probedMaxOutput`); the moment the author overtypes it, grey dot + 「手填 · 覆盖 08-30 实测 131,072」. The measurement is never discarded, only covered. The same green dot precedes `ctx` on the list row.
- **「将发送」** sits above the button bar, mono 11px, and is computed by `lib/ai/modelSummary.wireSummary` **from the adapters' own body functions** — a second table of "what the adapter does" is how a summary drifts. Fields sent only on structured tasks carry 「· 结构化任务时」. It is *not* empty for an undeclared OpenAI-family model (the JSON mode structured tasks get by default is real), and honesty there beats the reassuring blank the design showed.

**The type is the drawer's shape** (设计稿 `05c 模型编辑` 屏 2a–2d):
- **① 类型条.** The six type chips left 身份 for a band under the header, each with an 8px square in its list-tag hue (`--color-type-*-fg`), plus one mono line naming the sections this type has. The type decides which sections exist, so it sits above them.
- **② Inapplicable sections are absent, not folded to 「不适用」.** Text / multimodal / vision / video get the four text sections; 音频 ASR is 身份 · 计费 · 转写 (the endpoint chips are their own section); image keeps its whole-block swap to 出图. A locked 「不适用」 header was a control that could never open — noise that looked like a setting.
- **③ 能力声明 in four groups** — 服务端工具 · 常驻授权 / 输入 / 输出格式 / 用途限定 — each under a `Subhead` (hairline + small label). The standing-grant sentence is said once on the tools group, not under every switch.
- **④ 翻译格式 only on a Text row** (and cleared on save elsewhere): Sakura is a text model, and a multimodal / vision row declared translate-only would silently leave the vision subagent's candidates too. This one changes behaviour, not just layout.
- **⑤ 节目录 replaces 「N 节有值」.** One short name per section this type has, with the 7px square: solid = holds a value, dashed = sends nothing; a click folds / unfolds that section. The index and the type line are computed from the same list as the body, so neither can name a section the body doesn't show.
Kept: 计费 second, 「将发送」 at the bottom, fold by has-value, dashed = not sent.

**可用性矩阵 is the standard way to say where a declaration reaches** (`panes/CapabilityMatrix.tsx`, 2026-09-19). Rows = capabilities, columns = the channel's routes (mono `Chat · Resp · Anth` badges, the current route's column on `--color-bg-selected`), cells ✓ / ? / — in success / warning / ghost ink, and the **reason on hover** — the capability table's reason code, sentence from `aiConfig.capReason.*`. Every cell is `capabilityVerdict`, so the matrix can't claim what the adapters don't do. It sits at the end of a 能力声明 group — 服务端工具, 输入, 输出格式 — only on a channel with more than one route (one route has nothing to compare; the switch hints speak for it), and a row appears when some route has it **or** the model declares it, so a grant the current route can't say is still visible and can be switched off. A new capability group reuses it rather than growing a table of its own.

**Where a value comes from (P6 界面, 2026-09-27).** 上下文 / 最大输出 / 思考类目 left empty follow the platform's row, the model catalog, the protocol default or the app default — and say so. One faint-dot `Note` under the field, sentence from `panes/valueNotes.ts` over `valueFacts` (`lib/ai/modelSummary.ts`): 「平台 · 智谱 BigModel 131,072 · 预算按它算，不发送」, plus 「max_tokens 发默认 32,768（只认手填的值）」 on a route that sends one; nothing known reads 「未知 · …」 rather than leaving the brief's 「跟随下方的来源」 pointing at nothing. A typed value equal to the tables' reads 「与…一致 · 清空后跟随它」, with what clearing gives up where it gives something up (「但发送前不再拦截」, 「max_tokens 改发 32,768」); a different one 「手填 · 覆盖…」 (the probe badge's shape — and on a filled field the probe badge wins; a cleared probed field adds 「实测 … 未采用」, so the measurement is still never discarded). The followed window is its stop's chip drawn **dashed** — the drawer's "chosen, sends nothing" — rather than a number squeezed into the exact-value box; the cap's placeholder is the followed number, or 「未知」. Folded, 限额 reads 「⬚ 跟随 · 窗口 1M · 上限 131,072」 and 思考 「⬚ 自动 → GLM-5.3」: the dashed square still says nothing is typed. On a new row, a recognized Model ID can populate type, context, output limit and thinking category. The identity section also offers a searchable preset picker. Automatic matching preserves overrides and opens the populated sections. An empty value continues to follow the existing resolution chain.

**值类矩阵** (`panes/ValueFactMatrix.tsx`) is the value-fact sibling of the 可用性矩阵, at the foot of 限额 on a multi-route channel: rows 类目 / 窗口 / 上限, the same table classes, each cell the number in full ink when typed and muted with a mono source word (平台 · 目录 · 协议 · 应用) when followed, and a second mono line 「max_tokens 32,768」 where the route sends something other than the cell. It is a table of its own, not rows in the 可用性矩阵: those cells are a verdict's glyph, these are numbers with a source.

Hints are two-tier: a one-line 「填什么」 (`aiConfig.models.brief*`, new copy) always visible, and 「为什么」 unfolding the existing full hint text. 「全部说明」 opens every block. Chip rows with a fixed pair pin 「自动 · 关闭」 first behind a 1px `ChipDivider`, then let the vendor presets wrap. List rows (19h) carry at most three declaration marks (思考 / 联网 / PDF / 译, then `+n`) — explicit declarations only, never auto, never on image models.

### 禁止 (Do NOT)
- Hardcode `rgba(…)` accent tints or `box-shadow: 0 …` — use tokens.
- Use gradient backgrounds on buttons/badges/active states.
- Add focus styles that only change `border-color` (use `:focus-visible` ring).
- Reset a control with `all: unset` and assume the focus ring survives — it does now (see 组件模式 above), but check with the keyboard, not the mouse: a control that is invisible or zero-sized at rest and only revealed on `:hover` is still a focus trap for keyboard users. Reveal it on `:focus-visible` too.
- Reach for a JS animation library for element-level motion — hover/press/enter accents stay **pure CSS** (tokens + keyframes) to stay lightweight.

### 例外 · 转场与浮层 (Exception — transitions & overlays)
**Motion** (`motion`, ex-`framer-motion`) is the one sanctioned JS animation library, used **solely** where a surface must animate *out* while another animates *in* — something CSS mount-only animations can't do. Two uses only:
- **Screen / content switches** — `LoreWall.tsx` (grid↔detail push), `AiPanel.tsx` (task/instruction config, enter-only keyed by selected task). `App.tsx`'s main view switch and `Sidebar.tsx`'s tab switch are a decision change from this (plan 044): both are reachable from ⌘1‥⌘5, a keyboard-triggered, high-frequency action, so they switch with no animation.
- **Overlay enter *and* exit** — `AiDrawer.tsx` (drawer slide-over), `SettingsPage.tsx` (settings). Each pairs with `<AnimatePresence>` so dismissal animates instead of snapping; don't put a mount-only CSS `animation:` back on their `.backdrop`/`.overlay`/`.drawer`/`.modal` classes. `CommandPalette.tsx` is a decision change from this: it is a keyboard-triggered, high-frequency surface, so it is deliberately zero-animation (except an 80ms scrim fade-in).

**Watch the containing block.** While a `motion` element is animating it carries a `transform`, and a transform makes the element a containing block for `position: fixed` descendants — a context menu or modal rendered inside a transitioning subtree will sit in the wrong place for the length of the transition. Motion resets `transform` to `none` at rest, so this is transient, but don't add an overlay that must stay usable *during* a transition without checking it.

Presets live in `src/lib/motion.ts` (`springScreen`/`springPanel`/`springDrawer`, `pushForward`/`pushBackdrop`, `panelFade`, `overlayFade`, `drawerSlide`, `fillLayer`). `<MotionConfig reducedMotion="user">` at the app root keeps every transition honoring `prefers-reduced-motion` — keep it there. Do **not** spread Motion into buttons, hovers, list items, or other element-level motion; those remain pure CSS keyframes. New modals that don't need a custom exit can still use the plain `scaleIn`/`fadeIn` keyframes.

**Occasional completion feedback** stays opacity-only with `--ease-out`: `LoreGenerator` fades a newly mounted result card in over 160ms; `ConfigRestoreModal` fades only the completed title and note over 200ms, leaving warnings and the close action immediate. Editing the same result does not replay its entrance. These short fades remain under reduced motion because they add no spatial movement.

**Onboarding step changes** are a narrow native **Web Animations API** exception: pointer clicks (`detail > 0`) fade the new step's existing content nodes from opacity 0 to 1 over 200ms with `--ease-out`; keyboard/assistive/programmatic clicks switch immediately. The trigger is captured before asynchronous provider saves or folder selection. Animating existing nodes avoids keyed form remounts and extra wrappers that would disrupt the flex layout. Navigation, spacers and the final start button stay immediate; there is no exit, transform, stagger or initial-show content animation. Each step change or unmount cancels the preceding animations, with fill mode `none` so opacity returns to its normal style. Reduced motion keeps this pure fade. This does not authorize WAAPI for hovers, buttons or lists.

**扮演的角色编辑切页**保留外层抽屉与花名册的布局。指针点击对话顶栏的编辑和编辑页返回箭头时，右栏新页分别从右、左轻推 12px 并淡入，160ms 用 `--ease-out`。减弱动态效果时只淡入 100ms。键盘和程序跳转即时完成，焦点和滚动无需等待动效。播放过程中再次操作会结束当前动效，避免定位菜单时使用移动中的坐标。

**Theme (light/dark) crossfade** is *not* Motion — it uses the native **View Transitions API** (`document.startViewTransition`) in `appStore.applyThemeAnimated`, so the whole UI cross-dissolves on a theme flip (CSS vars change instantly, so only a full-page snapshot can crossfade everything). Timing is tuned via `::view-transition-old/new(root)` in `global.css`; it no-ops on webviews without the API and is skipped under `prefers-reduced-motion`.

### 长输出恢复入口

聊天和任务面板顶部共用一条原生折叠栏「已保存的输出」，显示条目数量；保存错误同时进入栏标题，折叠时也不能隐藏失败。展开后每条可查看、复制、继续写、保留或丢弃。正文使用只读文本框，保证中断于 Markdown 结构中间时仍能取回全部原文。可选分节表单放在同一栏的次级折叠区，避免正常短回复增加必填项；所有颜色使用现有主题令牌。见 [长输出恢复](../feature/agent/long-output-recovery.md)。

### 分类自定义特征槽位（2026-10-11）

分类菜单、工作台、新建分类与特征编辑器共用一个 640px 编辑弹窗。标题区说明槽位属于整个
分类及本项目；内置槽位作为只读标签，作者槽位使用细线分隔的编辑段。名称、说明、建议标记
常显，创建默认值收进可展开区域。上下移按钮支持键盘，不引入拖拽依赖。删除在段内先报使用数
并说明仅移除归类定义、内容不受影响。footer 固定，错误保留在表单中，保存期间禁用控件与关闭。
新建分类的槽位可留空；无槽位的特征表单仍有新建槽位按钮。槽位单独保存的行为在标题说明中
明确表达，避免取消特征后误以为槽位也被撤销。

### Chat command menu

The chat composer's slash-command panel uses existing elevated-surface, border,
text, accent-selection and shadow tokens. Completion floats above the composer with a bounded scroll area. Executing
`/help` or `/mcp` opens a separate ModalShell dialog with local usage guidance,
an explicit close action and (for MCP) server discovery controls; command names use the monospace token. Server statuses and
refresh controls share the same theme palette, including installed themes.

Sent chat messages render executable `/settings`, `/imageGen` and `/server:tool` prefixes as
inline monospace command labels, using accent tint, accent text and a neutral
border. This separates the invocation from its request without suggesting a
clickable control. Long names wrap within narrow chat rails; the original token,
whitespace and request remain intact for copying and history. File paths and
unrecognized slash prose retain ordinary text styling. Existing `@` references
keep their accent text. This is presentation only and never changes execution.

### 莫兰迪花园 · 暮色

下载主题 `themes/morandi-garden-dark.css` 提供炭灰绿底、雾豆绿强调与灰陶棕陪衬；与浅色版共用 `morandi-garden.css` 排版。完整核心令牌覆盖菜单、二级菜单及焦点环，避免组件级颜色覆盖。配色与安装说明见 [Morandi Garden](../../themes/morandi-garden.md)。
