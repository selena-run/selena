// 皮肤目录 —— 内置表 + 解析规则。方案见 设计文档 §5.1 / §5.2。
//
// 这份文件主进程和渲染层共用,所以**只放纯数据和纯函数**,不 import react / electron / node。
//
// ── 为什么原来是「四份要对齐的清单」,现在是一份 ──────────────────────────────────
// 第 1 期之前,一套皮的 id 同时写在:`shared/store.ts` 的 `SkinId` 联合、`main/store.ts` 的
// `SKIN_IDS`、`skins/index.ts` 的 `SKINS`、`shared/skin-boot.ts` 的 `SKIN_BOOT_BG`。漏一处的
// 后果是「存档存不下 / 设置页选不出来 / 冷启动闪错色」这类静默降级。
// 现在 `SkinId` 是 `string`,合法性由**目录里有没有**决定;开机底色是清单的 `bootBg` 字段。
// 插件皮(第 2 期)进来以后,目录 = 这张内置表 + 通过加载闸的插件皮,形状不变。
//
// ── 存的和用的分开(§5.1)───────────────────────────────────────────────────────
// `selena-state.json` 里的 `skinId` 原样保存用户选的值(哪怕目录里此刻没有它:插件停用 /
// 卸载 / 没过加载闸);**实际生效的**由 `resolveSkinId` 算 —— 目录里有就用它,没有就 selena。
// 插件装回来,原来选的皮自动恢复。
//
// ⚠️ 品牌文案里**没有函数**:原来 selena 的题注是 TS 函数(拿用户名字拼句子),插件清单是
//    JSON 写不了函数,所以改成 `{me}` 模板 + 一句 `…NoName`(没填名字时说什么)。
//    `shared/profile.ts` 的 `chatelaineTagline` 留着给别处用,两者的一致性由 skin-catalog.test.ts 钉住。

/** 皮的 id。第 1 期起是 `string`:合法与否看目录,不看类型。 */
export type SkinId = string

/** 缺字段(老存档)、目录里没有的值,都按这一套画。**必须**和 main/store.ts 的 DEFAULT_STATE.skinId
 *  以及 App() 里那个 useState 初值是同一个值。 */
export const DEFAULT_SKIN_ID = 'selena'

/** 这个 skin 支持哪些明暗态。设置页据此把不支持的按钮置灰(设计文档 §3 取舍②)。 */
export type SkinMode = 'light' | 'dark'

/** 秘书面板的布局变体 —— 核心提供、皮来选(§2)。新增一种 = 发核心版本。 */
export const BUTLER_SHELLS = ['panel', 'console'] as const
export type ButlerShell = (typeof BUTLER_SHELLS)[number]

/**
 * 品牌文案。缺的字段回落到 `selena` 那份(`resolveBrand` 负责兜)。
 *
 * 带名字的句子写成模板:`{me}` 会被换成设置→通用里的名字;没填名字时用 `…NoName` 那句。
 * 模板里没有 `{me}` 的句子不需要 `…NoName`。
 *
 * ⚠️ 只放**纯文本**。顶栏字标旁边的小图形之类走图形槽位(`glyphs.tsx` 的 `BrandCoin`,
 *    `data-slot="brand-coin"`,核心里默认隐藏),不在这张表里:**文字进注册表、图形进 CSS。**
 */
export interface SkinBrand {
  /** 顶栏字标的**文本**部分。 */
  wordmark?: string
  /** 顶栏字标下面那行小字。 */
  tagline?: string
  taglineNoName?: string
  /** 新会话页那行大字。 */
  greetingName?: string
  /** 新会话页的标题,两种模式各一句。 */
  greeting?: { general: string; project: string }
  /** 秘书面板头部那两行(粗体 + 小字)。粗体留空 = 用用户自己的 profile 名字。 */
  butlerHeader?: { title: string; sub: string; subNoName?: string }
}

/** 一套皮的声明。字段和插件清单 `skins[]` 一一对应(§5.2)。 */
export interface SkinManifest {
  id: SkinId
  /** 设置页显示的名字。 */
  name: string
  modes: SkinMode[]
  /**
   * 开机底色 —— CSS 里 `--bg` 的副本,给主进程用(它读不到 CSS),冷启动时铺
   * `BrowserWindow.backgroundColor`,治「先闪一片别的颜色」。
   *
   * ⚠️ 抄出来的值配了机器断言:`styles.lint.test.ts` 的「开机底色和 CSS 的 --bg 逐个一致」
   *    按四级层叠把 CSS 里真正的 `--bg` 解出来对。插件皮的同一条判据在加载闸 G4(第 2 期)。
   * ⚠️ 只有一态的皮两档写同值:它的 `--bg` 定义在 `:root[data-skin='<id>']` 上,
   *    明暗两块表改不动它。写成两档是为了让所有皮的形状一致。
   */
  bootBg: { light: string; dark: string }
  brand?: SkinBrand
  /**
   * 秘书面板的**外壳形态**。`'console'` = 第 27 轮那台游戏机:控制区(快捷 chips + 语音键
   * + 发送键)整块从原位置搬进 deck,原位置**不渲染**。
   *
   * 为什么是一个枚举而不是四个布尔:改之前这件事散成 `settings.tsx` 里四处按皮 id 的判断,
   * 而那四处必须**同时**成立。收成一个声明之后由类型系统保证。
   */
  butlerShell?: ButlerShell
  /**
   * 对话里文件改动 diff 块的**默认**配色档(设置 → 编辑器 →「文件改动 diff 块」)。不给 = 'dark'
   * (基座的默认:浅色界面里也是深底 diff,像终端)。只在用户**从没手动选过**时生效 ——
   * localStorage 里有 `selena.diffTheme` 就以那个为准,换皮不会把用户的选择冲掉。
   * 手账给 'auto':纸面 + 墨线的皮里突然一块黑底终端,比任何一处配色都扎眼(2026-12-08 用户定)。
   */
  defaultDiffTheme?: 'auto' | 'light' | 'dark'
  /**
   * 文件树图标主题的**默认**值(icons/index.tsx 的 ICON_THEMES id)。不给 = 基座默认
   * (DEFAULT_ICON_THEME_ID)。和 defaultDiffTheme 同一套语义:只在用户**从没手动选过**时生效
   * —— 持久化里 `iconTheme === ''` 才算没选过,选过的值换皮不动。
   * 手账给 'catppuccin':Selena 自带那套是单色线稿、Material 是高饱和实块,都不是纸面手账;
   * Catppuccin 是粉彩描边,再由手账皮插件的 CSS 换成手账线色 + 马克笔底(2026-12-09 用户定 D2)。
   */
  defaultIconTheme?: string
  /**
   * md 里的 ```d2 图用**手绘**模式画(D2 的 `sketch`:线条抖动 + 斜纹填充)。不给 = 规整线条。
   * 只是排版开关;颜色照旧跟皮(styles.css 的 `.md-d2` 那组 `--d2-*`)。手账给 true(2026-12-17
   * 用户点名「手帐 skin 使用手绘风格」)。其余几支皮的线条本来就是规整的(像素 / 墨线 / 倒影)。
   */
  diagramSketch?: boolean
}

/**
 * 内置的皮。⚠️ 这里出现皮的 id 字面量是它的本职(styles.lint.test.ts 那条「skin 分支只许待在
 * 注册表里」对这个文件豁免);别处按 id 写死的分支都是 bug —— 插件皮进来以后尤其如此。
 *
 * 第 4 期(2026-12-21)四套皮迁成外观插件以后,这张表只剩 selena;那几套的清单和来历注释
 * 跟着搬进了各自插件的 `selena-plugin.json` / README。
 */
export const BUILTIN_SKINS: SkinManifest[] = [
  // 它的 `brand` 是**兜底那一份**(`resolveBrand` 拿它填别人缺的字段),所以这里必须写全。
  {
    id: 'selena',
    name: 'Selena',
    modes: ['light', 'dark'],
    bootBg: { light: '#f5f6f8', dark: '#17181c' },
    brand: {
      wordmark: 'Selena',
      tagline: "{me}'s Chatelaine",
      taglineNoName: 'Your Chatelaine',
      greetingName: 'Selena',
      greeting: {
        general: '你好,我是 Selena。今天要处理点什么?',
        project: '你好,我是 Selena。今天想做点什么?'
      },
      // title 留空 = 用用户自己的 profile 名字(见 butler-hub.tsx 那处的 || )。
      butlerHeader: { title: '', sub: "{me}'s Chatelaine", subNoName: 'Your Chatelaine' }
    }
  }
]

/** 皮的 id 长什么样:和插件 id 同一个形状(§5.1)。存档里不合这个形状的值当脏值丢掉。 */
const SKIN_ID_RE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/
export const isSkinIdShape = (s: unknown): s is SkinId => typeof s === 'string' && SKIN_ID_RE.test(s)

/** 目录里有它就用它,没有就 selena(§5.1「存的和用的分开」)。 */
export function resolveSkin(catalog: readonly SkinManifest[], id: SkinId | undefined): SkinManifest {
  return catalog.find((s) => s.id === id) ?? catalog.find((s) => s.id === DEFAULT_SKIN_ID) ?? BUILTIN_SKINS[0]
}

/** 只在内置表里查。主进程第 2 期之前、以及测试用。 */
export const findBuiltinSkin = (id: SkinId | undefined): SkinManifest => resolveSkin(BUILTIN_SKINS, id)

/** `resolveBrand` 的产物:所有句子都已经代入了名字。 */
export interface ResolvedBrand {
  wordmark: string
  tagline: string
  greetingName: string
  greeting: { general: string; project: string }
  butlerHeader: { title: string; sub: string }
}

/**
 * 代入名字。`me` 为空且给了 `noName` ⇒ 用 `noName`;否则把 `{me}` 换成名字。
 * 单趟替换:名字里自己带 `{me}` 不会被再展开一次。
 */
export function fillMe(t: string, noName: string | undefined, me: string): string {
  if (!me && noName !== undefined) return noName
  return t.split('{me}').join(me)
}

/** `selena` 那份品牌文案 —— 所有缺省值的来源。 */
const BASE_BRAND = BUILTIN_SKINS[0].brand as Required<SkinBrand>

/**
 * 这套皮的品牌文案,**缺的字段用 `selena` 那份填**。
 *
 * 这条回落是"新增一套皮不用动框架代码"的关键一半:新皮的 manifest 里 `brand` 可以整个
 * 不写(那它就长着 Selena 的脸,但**不会崩、也不会空白**),想改哪句就只写那一句。
 * 一句话和它的 `…NoName` 是一对:皮给了 `tagline` 就连同自己的 `taglineNoName` 一起用,
 * 不会拼出「皮的有名字版 + selena 的没名字版」。
 *
 * `me` = 设置→通用里的名字(空串 = 没填),见 use-profile.ts 的 `useMyName`。
 */
export function resolveBrand(skin: SkinManifest, me = ''): ResolvedBrand {
  const b = skin.brand
  const tag = b?.tagline !== undefined ? [b.tagline, b.taglineNoName] : [BASE_BRAND.tagline, BASE_BRAND.taglineNoName]
  const hdr = b?.butlerHeader ?? BASE_BRAND.butlerHeader
  return {
    wordmark: b?.wordmark ?? BASE_BRAND.wordmark,
    tagline: fillMe(tag[0] as string, tag[1], me),
    greetingName: b?.greetingName ?? BASE_BRAND.greetingName,
    greeting: b?.greeting ?? BASE_BRAND.greeting,
    butlerHeader: { title: hdr.title, sub: fillMe(hdr.sub, hdr.subNoName, me) }
  }
}
