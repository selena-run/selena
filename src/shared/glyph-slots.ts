/**
 * 图形槽位名字表 —— 皮肤插件换图标 / 品牌图形用的**公开 API**(皮肤插件化第 3 期,
 * 设计文档 §5.5)。
 *
 * 每个图标组件渲染出来的 `<svg>` 都带 `data-glyph="<名字>"`,品牌图形的容器带
 * `data-slot="<名字>"`。插件皮的 CSS 照这两个属性选中它,把原来的矢量画法藏掉、换成自己的图:
 *
 * ```css
 * :root[data-skin='mint'] svg[data-glyph='gear'] > * { display: none; }
 * :root[data-skin='mint'] svg[data-glyph='gear'] {
 *   background: currentColor;
 *   mask: url("data:image/svg+xml,…") center / contain no-repeat;
 * }
 * ```
 *
 * ⚠️ 这张表跟着 `PLUGIN_API_VERSION` 走(`shared/plugins.ts`):
 *    - **加名字**是兼容的,升补丁号;
 *    - **改名 / 删名 / 改一个名字指的图形**是破坏性的 —— 已经上源的皮会悄悄换不到图,不报错。
 *    `glyph-slots.test.tsx` 把渲染出来的名字和这张表逐个对过,两边不一致就红。
 *
 * 命名:组件名去掉 `Icon` 前缀和 `Glyph` 后缀,转 kebab-case(`IconArrowRightGlyph` → `arrow-right`)。
 * 撞名的按**形状**另起(`</>` 是 `code-slash`,`< >` 是 `code`),局部组件按用途起。
 */

/** 图标槽位 —— `svg[data-glyph]`。 */
export const GLYPH_NAMES = [
  // glyphs/actions.tsx
  'search', 'zoom-in', 'video', 'chat', 'pencil', 'edit-mode', 'play', 'stop', 'arrow-right', 'check', 'x',
  // glyphs/buttons.tsx
  'hand', 'code-slash', 'plug', 'plan', 'zap', 'tokens', 'dumbbell', 'info', 'mic', 'gear', 'bell', 'tasks',
  'monitor', 'tablet', 'phone', 'gift',
  // glyphs/composer.tsx
  'plus', 'grow', 'shrink', 'flame', 'moto',
  // glyphs/document.tsx
  'file', 'folder', 'cartridge', 'eye', 'popout', 'diff', 'save',
  // glyphs/git.tsx
  'fetch', 'pull', 'push', 'branch', 'keyboard', 'dots', 'refresh', 'caret-down', 'arrow-up', 'arrow-down',
  'list', 'tree', 'history', 'refresh-double',
  // glyphs/image-view.tsx
  'fit-whole', 'fit-width', 'fit-height', 'minus', 'bg-checker', 'bg-light', 'bg-dark', 'contrast', 'stairs',
  'smooth',
  // glyphs/inline.tsx
  'sun', 'memory', 'code', 'doc', 'globe', 'clock', 'stopwatch', 'stamp', 'image', 'layers', 'key', 'warn',
  'rocket',
  // ui-shared.tsx
  'copy', 'check-large', 'panel-left', 'panel-right', 'panel-bottom', 'panel-top', 'layout',
  // 各处的局部图标
  'tag', 'rename', 'trash', 'run-stop', 'lock', 'pin', 'chevron', 'quill', 'flag', 'sched-folder', 'sparkle',
  'sched-pin', 'calendar'
] as const

export type GlyphName = (typeof GLYPH_NAMES)[number]

/** 插件面板的标签能直接写名字用的图标(`PluginPanelDef.glyph`)。只加不删:删一个,用着它的面板就剩一个首字母。 */
export const PANEL_GLYPHS = ['rocket', 'branch', 'chat', 'clock', 'image', 'layers', 'list', 'search'] as const satisfies readonly GlyphName[]
export type PanelGlyph = (typeof PANEL_GLYPHS)[number]
export const isPanelGlyph = (v: unknown): v is PanelGlyph => (PANEL_GLYPHS as readonly unknown[]).includes(v)

/**
 * 同一个槽位按状态画法不同的,状态写在 `data-glyph-variant` 上(空格分隔,用 `~=` 选)。
 * 没列在这里的槽位不带这个属性。
 *
 * - `panel-*`:`filled` = 那块面板开着(实心带),不带 = 关着(一道分隔线)。
 * - `layout`:列出**开着**的面板 id(`toolbar` / `files` / … 见 `shared/panels.ts`),全关时不带。
 * - `cartridge`:`open` = 用户打开的已有文件夹(贴纸实心),不带 = app 里新建的项目。
 * - `pin`:`on` = 已钉住。
 * - `chevron`:`left` / `right`。
 */
export const GLYPH_VARIANTS: Readonly<Partial<Record<GlyphName, string>>> = {
  'panel-left': 'filled',
  'panel-right': 'filled',
  'panel-bottom': 'filled',
  'panel-top': 'filled',
  layout: '<开着的面板 id,空格分隔>',
  cartridge: 'open',
  pin: 'on',
  chevron: 'left | right'
}

/**
 * 品牌图形槽位 —— `[data-slot]`,落在**容器**上(不一定是 `<svg>`)。
 * 多色的,皮用 `background-image` 换;明暗两档取值不同的颜色要各烤一张图(§6.1)。
 *
 * - `brand-mark`:品牌标志(顶栏、空白页、设置页「关于」)。
 * - `brand-vine`:顶栏字标后面那条装饰线。
 * - `brand-coin`:顶栏装饰金币。核心默认**不显示**这个槽位,皮要用就自己 `display` 出来。
 * - `butler-avatar`:秘书头像。`data-slot-variant` 是落点:`launcher`(标题栏那颗开合按钮,18px)/ `panel`(秘书面板里)。
 *   用户传了图片的话这个槽位是 `<img>` 不是 `<svg>`,换图要用 `content: url(…)`。
 */
export const SLOT_NAMES = ['brand-mark', 'brand-vine', 'brand-coin', 'butler-avatar'] as const

export type SlotName = (typeof SLOT_NAMES)[number]
