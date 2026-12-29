// 待办「来源」的唯一真值:名字 + 色档 + 那枚图标的几何。
//
// 为什么在 shared 而不是在渲染层(2026-08-07 手机端也要画这枚图标时搬过来的):
// 电脑端和手机端画的必须是**同一枚**图标 —— 一边月历一边 emoji,那不是两种风格,是让人
// 以为这是两种来源。而两端的渲染方式天差地别(渲染层是 React 组件,手机端是拼 HTML 字符串),
// 所以这里存的是**几何 + 登记表**,各端只负责把它变成自己的 DOM:
//   · 渲染层 → src/renderer/src/task-source-glyphs.tsx(JSX)
//   · 手机端 → glyphMarkup()(下面,返回字符串)
//
// ⚠️ 登记表刻意**不**拆成「数据在这、图标在那」两半 —— `SOURCE_KINDS` 当初就是因为 butler
// 漏登记、掉进兜底才建的,拆开就是给"两处有一处忘了改"留门。同理,新增一个 kind 只改这一个
// 文件:`glyph` 是个联合类型,渲染层那张组件表少一枚当场类型报错。
//
// ⚠️ 这个模块**不许**有任何依赖(不 import React、不碰 window)—— 手机端的 boundary 单测
// 只放行 `@shared/*`,而渲染层那边 task-types.ts 也是个"纯 node 环境跑得起来"的 helper。

// ── 色档 ──────────────────────────────────────────────────────────────────────

/**
 * 来源的色档。存的是**档名**而不是 `var(--info)` 那样的成品颜色 —— 因为有三种用法:
 *  * 待办清单/详情:内联 `color`,取 `sourceTint(tone)`;
 *  * 秘书面板「今天」:只能挂 class(`.is-info`),由 CSS 决定颜色 —— 那块玻璃卡是**恒浅**的,
 *    不跟应用主题走,深色主题的 `--info`(提亮过的 #3f8cff)压上去会发虚,所以它有自己的一档;
 *  * 手机端:CSS 变量名是另一套(`--gold` 而不是 `--brand-gold`),也只能挂 class。
 * 各处各写一份颜色早晚漂移,所以颜色只有档名这一个真值。
 */
export type SourceTone = 'info' | 'brand-gold' | 'muted'

// ── 图标几何 ──────────────────────────────────────────────────────────────────

/** 16 网格的画布。两端都照抄它,别各写各的 viewBox(viewBox 必须等于渲染尺寸,给 12/13/14
 *  就等于放弃像素对齐 —— 理由见 ui-shared 的 `Svg` 注释)。 */
export const GLYPH_BOX = {
  viewBox: '0 0 16 16',
  strokeWidth: 1,
  strokeLinejoin: 'round'
} as const

/**
 * 一枚图标里的一个形状。存成描述而不是 SVG 字符串:渲染层要的是 JSX 元素,拼字符串那边要的
 * 是标签文本,存成字符串就等于逼 React 那端用 dangerouslySetInnerHTML。
 *
 * `solid: true` = 填充(`fill: currentColor` + 不描边),默认是 1px 描边。
 */
export type GlyphShape =
  | { el: 'path'; d: string; solid?: true }
  | { el: 'rect'; x: number; y: number; width: number; height: number; rx: number }
  | { el: 'circle'; cx: number; cy: number; r: number }

export type GlyphName = 'calendar' | 'sparkles' | 'bubbles' | 'pencil' | 'dot' | 'repeat' | 'sliders'

/**
 * 能当**来源**用的那几枚。`repeat` 和 `sliders` 被排除在外 —— 前者不是出处而是同一行上的
 * 另一件事(这条待办会重复),后者根本不在清单行上(它是手机端输入排那颗「明细」键)。
 * 登记表里填它们就是把两码事说成一码事。类型挡在这儿,单测再钉一遍。
 */
export type SourceGlyphName = Exclude<GlyphName, 'repeat' | 'sliders'>

/**
 * 待办行上的那几枚图标 —— 来源五枚(2026-08-01 定稿,用户在比稿台上按 16px 真实尺寸挑的)
 * 加行尾那枚 ↻。
 *
 * 来源那五枚是**同一组**:出现在待办清单每一行的行首,五选一,所以只跟彼此比 —— 必须一眼分得开。
 * 此前的写法是 emoji / 字符(`📅 ✦ 💬 ✎`),`📅` 会渲染成彩色 emoji,和这套 1px 描边的
 * 灰线图标完全不是一种语言。
 *
 * ⚠️ 它们在电脑端同时**取代了原先那道 3px 左色条**(`.tv-card::before`,已删)。来源在那一行
 * 因此只剩这一处表达 —— 窄栏降级和 compact 分栏都**不许**再把 `.tv-src` 藏掉。
 *
 * 画法约定(16 网格 / 线宽 1 / 坐标落 .5 / 填充图形落整数)见 ui-shared 的 `Svg` 注释。
 */
export const GLYPH_SHAPES: Record<GlyphName, readonly GlyphShape[]> = {
  /** 日历会议 —— 月历。刻意**不画成一块屏**:会议状态图章(`IconStampGlyph`)
   *  就是投影屏 + 勾,配的还是同一支 `--info` 蓝,而两者会出现在同一行、只隔两三个元素。 */
  calendar: [
    { el: 'rect', x: 1.5, y: 3.5, width: 13, height: 11, rx: 1.5 },
    { el: 'path', d: 'M1.5 7.5h13' },
    { el: 'path', d: 'M4.5 1.5v3M11.5 1.5v3' }
  ],
  /** 秘书 —— 双星(大 + 小)。**填充**而不是描边:四角星的尖端在 1px 勾边下只剩两条快要
   *  相交的线,16px 上糊成一个圆点。小的那颗是它与"单颗四角星"的唯一区别,别删。 */
  sparkles: [
    { el: 'path', solid: true, d: 'M6.6 3.4Q7.25 7.65 11.5 8.3Q7.25 8.95 6.6 13.2Q5.95 8.95 1.7 8.3Q5.95 7.65 6.6 3.4Z' },
    { el: 'path', solid: true, d: 'M12.7 1.4Q13 3.4 15 3.7Q13 4 12.7 6Q12.4 4 10.4 3.7Q12.4 3.4 12.7 1.4Z' }
  ],
  /**
   * IM 消息 —— 双气泡(后面那只从右上角探出来)。"有人在跟你说话";单只气泡读作"一条消息",
   * 而这个来源讲的是对话。
   *
   * **不能换成单气泡**(试过,否决):单只圆角矩形 + 尾巴的轮廓和月历太像,而两者**同为
   * `--info` 蓝**、又会同时出现在一份清单里 —— 唯一分开它们的就是这个不对称的双层轮廓。
   *
   * 几何是量出来定的(用户报"是不是太宽",第一版实测 28×25 设备像素、宽高比 1.12 —— 和月历
   * **同宽**却矮 2px,所以读着扁;列直方图右侧还有个洞:主体结束后孤零零立着后气泡的右壁)。
   * 现在两处都治了:后气泡右壁 14.5→13.5,且它的下沿 `h-2` **正好收在前气泡的右壁 x=10.5 上**
   * —— 两只连成一体,不再有悬空的竖墨。坐标全落 .5(唯一的整数是尾巴尖 y=13,那是个顶点、
   * 不是直线段,不影响像素对齐)。
   */
  bubbles: [
    { el: 'path', d: 'M4.5 5.5v-3a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-2' },
    { el: 'path', d: 'M2.5 5.5h7a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4.5l-3 2.5V6.5a1 1 0 0 1 1-1z' }
  ],
  /** 手工(你自己记的)—— 铅笔。 */
  pencil: [
    { el: 'path', d: 'M11.6 1.9 14.1 4.4 5 13.5l-3.5 1 1-3.5z' },
    { el: 'path', d: 'm9.8 3.7 2.5 2.5' }
  ],
  /** 兜底 —— 没登记的 kind。空心小圆,不占眼(有名字的来源才该被认出来)。 */
  dot: [{ el: 'circle', cx: 8, cy: 8, r: 3 }],
  /**
   * ↻ 重复 —— **不是来源**(所以 `SourceGlyphName` 把它排掉了),是行上的另一件事:这条待办
   * 会按规则再来一次。它住在这张表里的理由只有一个 —— 它和来源图标画在**同一行、同一套
   * 16 网格、同样的 1px 描边**,分家就是给"两处画法慢慢漂移"留门(电脑端 2026-08-07 之前
   * 正是自己在 task-row.tsx 里画了一份)。
   *
   * 两截箭头首尾相衔的方环,不是整圈的 ↻:整圈在 16px 上箭头尖会贴到环身,糊成一个圆。
   */
  repeat: [
    { el: 'path', d: 'M11 1.5 13.5 4 11 6.5' },
    { el: 'path', d: 'M2.5 7.5v-1A2.5 2.5 0 0 1 5 4h8.5' },
    { el: 'path', d: 'M5 14.5 2.5 12 5 9.5' },
    { el: 'path', d: 'M13.5 8.5v1a2.5 2.5 0 0 1-2.5 2.5H2.5' }
  ],
  /**
   * 推子 —— 手机端输入排那颗「明细」键(记一件事**并且**进详情配计划/截止/标签/备注)。
   * 同样**不是来源**(`SourceGlyphName` 排掉了它),住在这张表里的理由和 `repeat` 一样:
   * 它和别处那些图标同一套 16 网格、同样的 1px 描边,分家就是给画法漂移留门。
   *
   * 两条推子而不是三条:16 网格上三行的间距只剩 3.5px,旋钮(直径 5px)会咬到上下两行,
   * 糊成一团。两条已经把"这里能调东西"说清楚了,而且旋钮一左一右,一眼看得出是可调的。
   * 线段端点**正好收在旋钮外缘**(6.5 = 8.5−2,10.5 = 8.5+2),不留悬空的墨。
   */
  sliders: [
    { el: 'path', d: 'M1.5 4.5h5' },
    { el: 'circle', cx: 8.5, cy: 4.5, r: 2 },
    { el: 'path', d: 'M10.5 4.5h4' },
    { el: 'path', d: 'M1.5 11.5h3' },
    { el: 'circle', cx: 6.5, cy: 11.5, r: 2 },
    { el: 'path', d: 'M8.5 11.5h6' }
  ]
}

// ── 来源登记表 ────────────────────────────────────────────────────────────────

export interface SourceInfo {
  label: string
  tone: SourceTone
  glyph: SourceGlyphName
}

/**
 * **核心自己的**来源(插件化 1b,方案 §2.5:核心说语义,插件说厂商)。
 *
 * 外部来源(日历同步、将来的插件)**不登记在这里**:它们在导入时把 `label / glyph / tone` 盖在
 * `task.source` 上(shared/tasks.ts 的 TaskSource),`sourceInfo()` 照着画。字形和色档只能从核心
 * 的固定表里挑(`SOURCE_GLYPHS` / `SOURCE_TONES`),认不出的回落 —— 插件塞不进自己的图形。
 */
export const SOURCE_KINDS: Record<string, SourceInfo> = {
  manual: { label: '手工', tone: 'muted', glyph: 'pencil' },
  // 秘书自己记下的事(butler-tools 的 add_task / 接受待裁决候选都落这个 kind)。以前没登记
  // → 走兜底的 '•' + 灰色,单行清单里那个孤零零的点读作噪点,左侧色条也和「手工」撞色。
  butler: { label: '助理', tone: 'brand-gold', glyph: 'sparkles' },
  'ai-daily': { label: '每日AI总结', tone: 'brand-gold', glyph: 'sparkles' }
}

/** 外部来源能挑的字形(= 能当来源的那几枚,见 `SourceGlyphName`)。 */
export const SOURCE_GLYPHS: readonly SourceGlyphName[] = ['calendar', 'sparkles', 'bubbles', 'pencil', 'dot']
/** 外部来源能挑的色档。 */
export const SOURCE_TONES: readonly SourceTone[] = ['info', 'brand-gold', 'muted']

const isSourceGlyph = (g: unknown): g is SourceGlyphName => typeof g === 'string' && (SOURCE_GLYPHS as readonly string[]).includes(g)
const isSourceTone = (t: unknown): t is SourceTone => typeof t === 'string' && (SOURCE_TONES as readonly string[]).includes(t)

/** 画来源只要这几样(取最小结构:手机端 / 渲染层 / 主进程各自的任务形状都能直接传)。 */
export type SourceLike = { kind?: string; label?: string; glyph?: string; tone?: string } | null | undefined

/**
 * 一条来源怎么画。核心 kind 查 `SOURCE_KINDS`;外部来源用它自己盖的 `label/glyph/tone`
 * (字形 / 色档不在固定表里的回落成 dot / muted);都没有就拿 kind 本身当名字,空的当「手工」
 * (旧数据里有没有 source 的)。
 *
 * 也接受裸 kind 字符串 —— 来源筛选的 chip 只有 kind;那时外部来源只能显示 kind 原文,
 * 想要好名字就把那一类的任意一条任务的 source 传进来(见 tasks.tsx 的来源筛选)。
 */
export function sourceInfo(src: SourceLike | string): SourceInfo {
  const s = typeof src === 'string' ? { kind: src } : (src ?? {})
  // hasOwn:kind 是数据,'toString' / '__proto__' 这类撞上原型链的不能被当成核心来源
  const k = s.kind ?? ''
  if (Object.prototype.hasOwnProperty.call(SOURCE_KINDS, k)) return SOURCE_KINDS[k]
  return {
    label: s.label || s.kind || '手工',
    tone: isSourceTone(s.tone) ? s.tone : 'muted',
    glyph: isSourceGlyph(s.glyph) ? s.glyph : 'dot'
  }
}

// ── 字符串渲染(手机端)────────────────────────────────────────────────────────

/**
 * 把一枚图标画成 `<svg>` 标签文本 —— 给拼 HTML 的那一端(手机端 tasks-view)用。
 *
 * 返回值是**可信的静态字符串**(几何全在上面这张表里,没有一个字节来自数据),所以调用处
 * 直接塞进 innerHTML 是对的,不要再 escape —— escape 了就会看到一行 `&lt;svg…`。
 */
export function glyphMarkup(name: GlyphName, size = 16): string {
  const body = GLYPH_SHAPES[name]
    .map((s) => {
      if (s.el === 'rect') return `<rect x="${s.x}" y="${s.y}" width="${s.width}" height="${s.height}" rx="${s.rx}"/>`
      if (s.el === 'circle') return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}"/>`
      return `<path d="${s.d}"${s.solid ? ' fill="currentColor" stroke="none"' : ''}/>`
    })
    .join('')
  return (
    `<svg width="${size}" height="${size}" viewBox="${GLYPH_BOX.viewBox}" fill="none" stroke="currentColor"` +
    ` stroke-width="${GLYPH_BOX.strokeWidth}" stroke-linejoin="${GLYPH_BOX.strokeLinejoin}" aria-hidden="true">${body}</svg>`
  )
}
