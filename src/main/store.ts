// ─────────────────────────────────────────────────────────────────────────────
// Persistence store — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// A tiny JSON-file store in `userData`. Deliberately NOT sqlite (yet): Electron's
// prebuilt ABI wouldn't be covered by a prebuilt better-sqlite3, forcing an
// @electron/rebuild toolchain now; the complex-query consumers (routines, audit,
// timelines) all land later. The data-access surface here is small and abstract,
// so a swap to sqlite later is contained. (See the plan's review §B.)
//
// Everything the renderer sends is UNTRUSTED (and on-disk state is user-editable),
// so both read and write paths run through `coerce()` — malformed input degrades to
// safe defaults, never throws.

import { join } from 'path'
import { app } from 'electron'
import { createWriter, readJson } from './store-file'
import type { AgentMode } from '../shared/agent'
import type { TabLayer } from '../shared/store'
import { coercePermRules } from '../shared/perm-rules'
import { isHarnessRuntime } from '../shared/engines'
import { coerceVine, DEFAULT_HANGER, DEFAULT_MOTION, DEFAULT_SKIN_ID, DEFAULT_TAB_STYLE } from '../shared/store'
import type {
  EffortChoice,
  HangerAnim,
  HangerChoice,
  HangerStyle,
  KeybindAction,
  MdPreviewMode,
  MotionChoice,
  PersistedState,
  PersistedTab,
  PreviewColorMode,
  SkinId,
  TabStyle,
  ThemeChoice
} from '../shared/store'
import { defaultKeybindings, isValidKeySignature, KEYBIND_ACTIONS, KEYBIND_KINDS, MUST_BIND, STORE_VERSION } from '../shared/store'
import { coerceLeaderKeys, effectiveLeaderKeys as mergeLeaderKeys } from '../shared/leader'
import { isSkinIdShape } from '../shared/skin-catalog'

const EFFORTS = new Set<EffortChoice>(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'])
const MODES = new Set<AgentMode>(['manual', 'edit', 'plan', 'auto'])
const THEMES = new Set<ThemeChoice>(['auto', 'light', 'dark'])
const PREVIEW_COLOR_MODES = new Set<PreviewColorMode>(['auto', 'light', 'dark', 'skin', 'native'])
const MD_PREVIEW_MODES = new Set<MdPreviewMode>(['skin', 'light', 'dark'])
const TAB_STYLES = new Set<TabStyle>(['chrome', 'safari', 'firefox', 'editor', 'underline'])
const MOTIONS = new Set<MotionChoice>(['full', 'reduced', 'off'])
/** A valid stored-image content-id (matches images.ts ID_RE); path-traversal proof. */
const IMAGE_ID_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/

/** Seed preset tags for daily-workspace auto-classification (user-editable). */
const DEFAULT_PRESET_TAGS = ['笔记', '待办', '技术问答', '运维排查', '文件整理']
const MAX_PRESET_TAGS = 24
const MAX_PRESET_TAG_LEN = 16

const DEFAULT_STATE: PersistedState = {
  version: STORE_VERSION,
  tabs: [],
  activeTabId: null,
  homepage: '',
  iconTheme: '',
  theme: 'auto',
  previewTheme: 'auto',
  mdPreviewTheme: 'skin',
  skinId: DEFAULT_SKIN_ID,
  backgroundImageId: '',
  // 2026-09-10 当天提到 85 又退回 50——见 App.tsx 同名字段头注,那次上调是误诊的补偿值,
  // 真根因(--wp-surface/--frost-* 两组颜色 token)修完后 50 本身对比度就够,不用再顶。
  backgroundTransparency: 50,
  memory: [],
  notifications: [],
  keybindings: {},
  presetTags: [...DEFAULT_PRESET_TAGS],
  // 待办的语义自动标签,默认**开** —— 理由见 shared/store.ts 那段头注(它是用户点名要的功能,
  // 默认关等于功能默认不存在)。同 leaderEnabled 那条:这个初值、shared 的注释、
  // App() 里的 useState 初值三处必须是同一个值。
  taskAutoTag: true,
  allowLocationWeather: true,
  weatherCity: null,
  defaultProjectDir: null,
  butlerHanger: { ...DEFAULT_HANGER },
  showTabNumbers: false,
  tabStyle: DEFAULT_TAB_STYLE,
  motion: DEFAULT_MOTION,
  // 背景氛围装饰层,默认**关** —— 理由见 shared/store.ts 里 `ambientDeco` 那段头注
  // (装饰不是反馈,没人操作时背景自己在动是干扰)。同 showTabNumbers 那条纪律:
  // 这个初值、shared 的注释、App() 里的 useState 初值三处必须是同一个值。
  ambientDeco: false,
  leaderKeys: {},
  // 默认**开**:前缀键天生不可发现,默认关等于功能默认坏掉。
  // (与 showTabNumbers 默认关不同 —— 那个是永久占像素,这个不按前缀键就零成本。)
  leaderEnabled: true
}

const HANGER_STYLES = new Set<HangerStyle>(['k1', 'k3', 'v3'])
const HANGER_ANIMS = new Set<HangerAnim>(['bounce', 'sway'])

/** 吊挂装饰:两个字段各自独立兜底 —— 旧状态里整个字段都没有,新版本里也可能只认得其中一个,
 *  一个不认识就整组退回默认会把用户另一个选择也抹掉。 */
function coerceHanger(raw: unknown): HangerChoice {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    style: HANGER_STYLES.has(o['style'] as HangerStyle) ? (o['style'] as HangerStyle) : DEFAULT_HANGER.style,
    anim: HANGER_ANIMS.has(o['anim'] as HangerAnim) ? (o['anim'] as HangerAnim) : DEFAULT_HANGER.anim,
    // ⚠️ 别忘了这一行:少了它,用户在设置里调好的藤蔓物理**存不下来** ——
    //    落盘前被 coerce 掉,重启就回默认。逐键夹取的规则在 shared/store.ts 的 coerceVine。
    vine: coerceVine(o['vine'])
  }
}

/** Coerce an untrusted preset-tags value: an array is taken as-is (trimmed/de-duped/
 *  capped) so a user who cleared them keeps them cleared; anything else seeds defaults.
 *  An empty list means「别限定我」— the classifier then coins its own tags (classify.ts),
 *  it does NOT turn auto-tagging off. */
function coercePresetTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_PRESET_TAGS]
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== 'string') continue
    const s = t.trim().slice(0, MAX_PRESET_TAG_LEN)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= MAX_PRESET_TAGS) break
  }
  return out
}

/** `''` 放行:那是用户在设置里把这个键清空了,丢掉它的话下次启动默认键又回来了。 */
export function coerceKeybindings(raw: unknown): Partial<Record<KeybindAction, string>> {
  const out: Partial<Record<KeybindAction, string>> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const action of KEYBIND_ACTIONS) {
    const v = (raw as Record<string, unknown>)[action]
    if (typeof v !== 'string') continue
    if (v ? isValidKeySignature(v, KEYBIND_KINDS[action]) : !MUST_BIND.has(action)) out[action] = v
  }
  return out
}

/** §6.5.7 会话层:只认 mcp/perm 两个键,其余一律丢弃(哪怕盘上真有别的键,也不是这一层的形状)。 */
function coerceTabLayer(raw: unknown): TabLayer | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: TabLayer = {}
  if (o['mcp'] && typeof o['mcp'] === 'object') {
    const mcp: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(o['mcp'] as Record<string, unknown>)) if (typeof v === 'boolean') mcp[k] = v
    if (Object.keys(mcp).length > 0) out.mcp = mcp
  }
  if (o['perm'] !== undefined) out.perm = coercePermRules(o['perm'])
  return Object.keys(out).length > 0 ? out : undefined
}

function storePath(): string {
  return join(app.getPath('userData'), 'selena-state.json')
}

// ── 渲染层自己拥有的那几块:主进程只看顶层形状 ──────────────────────────────────
//
// `recentCommands` / `macros` / `minibufferHistory` / `recentFiles` / `bookmarks` / `closedPanels`
// 的**含义**全在渲染层(命令 id、宏的步骤、历史环的键、项目相对路径、书签、关过的插件面板),逐条兜底也住在那边:
// coerceRecentCommands、coerceMacros、coerceHistories、coerceRecentFiles、coerceBookmarks、coerceClosedPanels。
// 主进程不认识这些词,拿它们当**不透明数据**带过就是对的 —— 同 tab-cold.ts 里聊天记录那一条
// (主进程只认是不是数组)。
//
// ⚠️ 但**必须显式带过**:下面的 `coerce()` 是白名单,它照着字段一个个搭出一个新对象。
//    漏写一行的后果不是报错,是那个字段在**每一次保存时**被静默丢掉(saveState 也过 coerce)
//    —— 内存里的 state 一直是对的,界面上一切正常,只有重启之后才看得出"我上次用的东西
//    怎么都没了"。2026-09-08 撞上过:这四个字段全都在被吃掉,谁都没报过错。闸在
//    store.test.ts「不透明字段必须原样带过」那一组。
//
// ⚠️ 顶层形状还是要看的:把一个字符串当历史环递给渲染层,那边 `Object.entries` 会拿到
//    逐个字符;`undefined`(而不是空壳)才等于"老存档里没有这个字段",渲染层各有各的默认。

/** 顶层是数组就原样带过,否则 undefined。 */
function passArray(raw: unknown): unknown[] | undefined {
  return Array.isArray(raw) ? raw : undefined
}

/** 顶层是普通对象(非数组)就原样带过,否则 undefined。 */
function passObject(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
}

/**
 * 那几块不透明数据。形状不对的字段**整条不出现**(不是给个空壳)—— 缺字段等于"老存档里
 * 没这东西",而空壳等于"用户把它清空了",两者在渲染层落到不同的默认。
 */
function passOpaque(o: Record<string, unknown>): Partial<PersistedState> {
  const out: Partial<PersistedState> = {}
  const cmds = passArray(o['recentCommands'])
  // 只留字符串:数组里混进对象的话,渲染层那边的 `RECENT.indexOf(id)` 会静默排错序。
  if (cmds) out.recentCommands = cmds.filter((x): x is string => typeof x === 'string')
  // `/` 菜单的使用历史。和 recentCommands 同样待遇(主进程不认识这些名字),但**必须
  // 单独列一行** —— 这个 coerce 是白名单,漏写的后果是"每次保存都静默丢掉它"。
  const slash = passArray(o['recentSlash'])
  if (slash) out.recentSlash = slash.filter((x): x is string => typeof x === 'string')
  // `/` 菜单的使用**次数**(火苗记号吃这一份,见 shared/store.ts 那两条字段的注释)。
  // 主进程同样不认识这些名字,只保证形状:值必须是正整数,别的丢掉。
  const slashN = passObject(o['slashUseCount'])
  if (slashN) {
    const kept: Record<string, number> = {}
    for (const [k, v] of Object.entries(slashN)) if (typeof v === 'number' && Number.isInteger(v) && v > 0) kept[k] = v
    out.slashUseCount = kept
  }
  const macros = passArray(o['macros'])
  if (macros) out.macros = macros
  const rings = passObject(o['minibufferHistory'])
  if (rings) {
    const kept: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(rings))
      if (Array.isArray(v)) kept[k] = v.filter((x): x is string => typeof x === 'string')
    out.minibufferHistory = kept
  }
  // 两张表**逐条**是什么形状由 coerceRecentFiles 说(它要丢绝对路径、NaN 时间戳),
  // 这儿只把这两个口子递过去 —— 类型上它们本来就是 `unknown`。
  const files = passObject(o['recentFiles'])
  if (files) out.recentFiles = { opened: files['opened'], written: files['written'] }
  const marks = passObject(o['bookmarks'])
  if (marks) out.bookmarks = marks
  const closedPanels = passObject(o['closedPanels'])
  if (closedPanels) out.closedPanels = closedPanels
  return out
}

/** Coerce arbitrary parsed JSON into a valid PersistedState (fail-safe, never throws). */
function coerce(raw: unknown): PersistedState {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE }
  const o = raw as Record<string, unknown>

  const tabs: PersistedTab[] = []
  if (Array.isArray(o['tabs'])) {
    for (const t of o['tabs']) {
      if (!t || typeof t !== 'object') continue
      const tt = t as Record<string, unknown>
      const id = typeof tt['id'] === 'string' ? tt['id'] : ''
      if (!id) continue
      const effort: EffortChoice = EFFORTS.has(tt['effort'] as EffortChoice) ? (tt['effort'] as EffortChoice) : 'high'
      const mode: AgentMode = MODES.has(tt['mode'] as AgentMode) ? (tt['mode'] as AgentMode) : 'edit'
      const layer = coerceTabLayer(tt['layer'])
      tabs.push({
        id,
        title: typeof tt['title'] === 'string' ? tt['title'] : null,
        model: typeof tt['model'] === 'string' ? tt['model'] : '',
        effort,
        mode,
        projectId: typeof tt['projectId'] === 'string' ? tt['projectId'] : '',
        sessionId: typeof tt['sessionId'] === 'string' ? tt['sessionId'] : null,
        // ⚠️ 2026-11-07 才补上(B17):10-18 给 PersistedTab 加这个字段时漏了这一行,于是每次
        //    saveState 都把它丢掉 —— 读者是 phone-chat 的 `listChats`(没有会话文件时拿它排序,
        //    否则新建的对话排到手机列表最后)和渲染层 `tabFromPersisted`(恢复后的 Tab.createdAt,
        //    下一次存盘再原样带回来)。解析不出时间的整条不出现:缺席 = 老存档 = "不知道",
        //    渲染层那边落到 '',**不**补造一个"刚刚"。闸在 store.test.ts 的 Required<PersistedTab> 往返。
        ...(typeof tt['createdAt'] === 'string' && Number.isFinite(Date.parse(tt['createdAt']))
          ? { createdAt: tt['createdAt'] }
          : {}),
        ...(typeof tt['acctId'] === 'string' && tt['acctId'] ? { acctId: tt['acctId'] } : {}),
        // 不认识的运行时(新版写的、旧版读)整格丢掉 = 回落 Claude Code,不丢整张标签。
        ...(isHarnessRuntime(tt['runtime']) ? { runtime: tt['runtime'] } : {}),
        // 聊天记录不在这儿 —— 在 tab-cold/(tab-cold.ts)。盘上要是还带着内联 log,
        // loadState 那边会记下来、index.ts 拒绝启动(见 stateHasInlineLogs)。
        ...(layer ? { layer } : {}),
        ...(tt['fast'] === true ? { fast: true } : {}),
        // 上限不在这儿管(色数是皮那边的事):越界的渲染层 fillTints 会当缺席重分。
        ...(Number.isInteger(tt['tint']) && (tt['tint'] as number) >= 0 ? { tint: tt['tint'] as number } : {})
      })
    }
  }

  const activeTabId =
    typeof o['activeTabId'] === 'string' && tabs.some((t) => t.id === o['activeTabId'])
      ? (o['activeTabId'] as string)
      : (tabs[0]?.id ?? null)

  const homepage = typeof o['homepage'] === 'string' ? o['homepage'] : ''
  const iconTheme = typeof o['iconTheme'] === 'string' ? o['iconTheme'] : ''
  const theme: ThemeChoice = THEMES.has(o['theme'] as ThemeChoice) ? (o['theme'] as ThemeChoice) : 'auto'
  const previewTheme: PreviewColorMode = PREVIEW_COLOR_MODES.has(o['previewTheme'] as PreviewColorMode)
    ? (o['previewTheme'] as PreviewColorMode)
    : 'auto'
  const mdPreviewTheme: MdPreviewMode = MD_PREVIEW_MODES.has(o['mdPreviewTheme'] as MdPreviewMode)
    ? (o['mdPreviewTheme'] as MdPreviewMode)
    : 'skin'
  // ⚠️ 只按**形状**收,不按「认不认识」收(skin-plugin 方案 §5.1「存的和用的分开」):
  //    插件皮停用 / 卸载 / 没过加载闸的那段时间,目录里没有它,但存档必须原样留着用户的选择,
  //    插件装回来才能自动恢复。实际画哪套由 `resolveSkin` 在用的地方算。
  //    形状不对的(非字符串、大写、带空格……)才是脏值,落回 DEFAULT_STATE.skinId。
  const skinId: SkinId = isSkinIdShape(o['skinId']) ? o['skinId'] : DEFAULT_SKIN_ID
  const backgroundImageId =
    typeof o['backgroundImageId'] === 'string' && IMAGE_ID_RE.test(o['backgroundImageId']) ? o['backgroundImageId'] : ''
  const rawTransparency = o['backgroundTransparency']
  const backgroundTransparency =
    typeof rawTransparency === 'number' && Number.isFinite(rawTransparency)
      ? Math.min(100, Math.max(0, Math.round(rawTransparency)))
      : 50

  const memory: PersistedState['memory'] = []
  if (Array.isArray(o['memory'])) {
    for (const m of o['memory']) {
      if (!m || typeof m !== 'object') continue
      const mm = m as Record<string, unknown>
      if (typeof mm['id'] === 'string' && typeof mm['text'] === 'string' && mm['text']) {
        memory.push({ id: mm['id'], text: mm['text'], createdAt: typeof mm['createdAt'] === 'string' ? mm['createdAt'] : '' })
      }
    }
  }

  const notifications: PersistedState['notifications'] = []
  if (Array.isArray(o['notifications'])) {
    for (const n of o['notifications'].slice(0, 100)) {
      if (!n || typeof n !== 'object') continue
      const nn = n as Record<string, unknown>
      if (typeof nn['id'] === 'string' && typeof nn['title'] === 'string') {
        const item: PersistedState['notifications'][number] = {
          id: nn['id'],
          ts: typeof nn['ts'] === 'string' ? nn['ts'] : '',
          title: nn['title'],
          body: typeof nn['body'] === 'string' ? nn['body'] : '',
          read: nn['read'] === true
        }
        // level / count / src 必须一起读回来。少了 `level`,重启后每条通知都退成 'info' ——
        // 于是**角标永远是 0**:一条真要你处理的提醒(插件授权掉了、待办到点了)只要跨过一次
        // 重启就再也不点亮角标了,而这恰恰是最该活到重启之后的那一类。`src` 少了则"办完自动
        // 扣除"失效(那条通知会挂着直到你手动点掉),`count` 少了合并次数从头数。
        if (nn['level'] === 'info' || nn['level'] === 'warn' || nn['level'] === 'error') item.level = nn['level']
        if (typeof nn['count'] === 'number' && Number.isFinite(nn['count']) && nn['count'] > 1) item.count = Math.floor(nn['count'])
        if (typeof nn['src'] === 'string' && nn['src']) item.src = nn['src'].slice(0, 200)
        notifications.push(item)
      }
    }
  }

  return {
    version: STORE_VERSION,
    tabs,
    activeTabId,
    homepage,
    iconTheme,
    theme,
    previewTheme,
    mdPreviewTheme,
    skinId,
    backgroundImageId,
    backgroundTransparency,
    memory,
    notifications,
    keybindings: coerceKeybindings(o['keybindings']),
    presetTags: coercePresetTags(o['presetTags']),
    // 缺字段 = 老存档 → 走默认(开)。同 leaderEnabled:只有显式 false 才算关 ——
    // 一个脏值把秘书的自动标签悄悄关掉,症状是"它怎么不猜了",查起来没有任何线索。
    taskAutoTag: o['taskAutoTag'] !== false,
    allowLocationWeather: typeof o['allowLocationWeather'] === 'boolean' ? o['allowLocationWeather'] : true,
    weatherCity: coerceWeatherCity(o['weatherCity']),
    defaultProjectDir: coerceDefaultProjectDir(o['defaultProjectDir']),
    butlerHanger: coerceHanger(o['butlerHanger']),
    showTabNumbers: o['showTabNumbers'] === true,
    // 回落值走 DEFAULT_TAB_STYLE(= DEFAULT_STATE.tabStyle),别在这儿写字面量 ——
    // 这个值最终会被盖成 <html data-tabstyle>,脏值只会命中不上任何 CSS 档、退成裸文字标签。
    tabStyle: TAB_STYLES.has(o['tabStyle'] as TabStyle) ? (o['tabStyle'] as TabStyle) : DEFAULT_TAB_STYLE,
    // 同上:脏值命中不上 `:root[data-motion]` 的任何一档,退回 :root 的基线时长 = 'full'。
    // 所以回落到 DEFAULT_MOTION 与"认不出就当 full"这两条是**同一个答案**,不会打架。
    motion: MOTIONS.has(o['motion'] as MotionChoice) ? (o['motion'] as MotionChoice) : DEFAULT_MOTION,
    // 同 showTabNumbers:缺字段/脏值一律当**关**,只有显式 true 才算开。装饰层宁可少开
    // 一次,也不要因为一个脏值让人以为"背景怎么自己动起来了"。
    ambientDeco: o['ambientDeco'] === true,
    leaderKeys: coerceLeaderKeys(o['leaderKeys']),
    // 缺字段 = 老存档 → 走默认(开)。只有显式的 false 才算关。
    leaderEnabled: o['leaderEnabled'] !== false,
    // ⚠️ 这一行别删:渲染层拥有的那四块(M-x 历史 / 宏 / minibuffer 环 / 最近碰过的文件)
    //    只靠它活着,漏了就是每次保存都被静默吃掉。整段理由见 passOpaque 上面。
    ...passOpaque(o)
  }
}

/** Coerce an untrusted weatherCity value into `{name, code}` (both non-empty strings) or null. */
function coerceWeatherCity(raw: unknown): { name: string; code: string } | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const name = typeof o['name'] === 'string' ? o['name'].trim() : ''
  const code = typeof o['code'] === 'string' ? o['code'].trim() : ''
  if (!name || !/^\d{5,12}$/.test(code)) return null
  return { name, code }
}

/** 只挡形状(必须是条绝对路径字符串),不挡「这个目录还在不在盘上」——那件事只有用到的
 *  那一刻才知道,coerce 在启动时就跑,查了也只是一份马上可能过期的快照。 */
function coerceDefaultProjectDir(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : ''
  return v.startsWith('/') ? v : null
}

// ── effective keybindings (defaults + persisted overrides) ────────────────────
// Consumed by index.ts's before-input-event router on EVERY keystroke, so it's an
// in-memory cache: hydrated from disk once, refreshed synchronously on every
// saveState (before the debounced disk write) so a re-recorded shortcut applies
// the moment settings change.
let kbCache: Record<KeybindAction, string> | null = null

/** The effective shortcut map (action → signature). */
export function effectiveKeybindings(): Record<KeybindAction, string> {
  if (!kbCache) kbCache = { ...defaultKeybindings(process.platform), ...loadState().keybindings }
  return kbCache
}

/**
 * 前缀空间(action → 前缀键之后那一记)。与 kbCache 同一条纪律:**路由每记按键都要读它**,
 * 所以是内存缓存,并在 saveState 里同步刷新 —— 用户在设置里改完立刻生效。
 */
let leaderCache: Partial<Record<KeybindAction, string>> | null = null

export function effectiveLeaderKeys(): Partial<Record<KeybindAction, string>> {
  if (!leaderCache) leaderCache = mergeLeaderKeys(loadState().leaderKeys ?? {})
  return leaderCache
}

/** 前缀键整个功能开不开(关掉 = 主进程连那一记都不拦)。 */
export function leaderEnabled(): boolean {
  return loadState().leaderEnabled !== false
}

/** The current preset tags (the classifier picks daily-workspace tags only from these). */
export function getPresetTags(): string[] {
  return loadState().presetTags
}

/**
 * 待办的语义自动标签开不开(`task-autotag.ts` 每趟开判之前读一次)。
 *
 * 每趟现读、不缓存:改完立刻生效,不用重启。这条路一天最多被读几次(sweep 有几秒去抖),
 * 不值得像 kbCache/leaderCache 那样为它养一个缓存 —— 那两个是**每记按键**都要读。
 */
export function taskAutoTagEnabled(): boolean {
  return loadState().taskAutoTag !== false
}

// In-memory current value. Once anything has been saved this IS the truth — main is the
// only writer of this file (the renderer ships the whole blob through saveState), so a
// read never needs to go back to disk. Deliberately NOT cleared after the write lands:
// clearing it would make loadState() fall back to the disk copy, which is exactly the
// read-after-write race this cache exists to close (and if a write FAILS, serving the
// stale disk copy would be strictly worse than serving what the user actually has).
let pending: PersistedState | null = null

// 去抖 + 原子写(store-file.ts)。原来这里是 `writeFileSync(整个文件)` —— 先截断再写,
// 进程在中间死掉就是一份空的/半截的 selena-state.json,而下面 readJson 的降级会把它
// 安静地变成"首次启动"。322 KB 的对话历史就这么没了。见 设计文档 P0-2。
//
// 聊天记录 2026-12-15 起不在这份文件里了(tab-cold.ts),剩下的是设置 + tab 元数据。
// 紧凑 JSON:没人手翻,缩进白占体积。
/** 正在写(或刚写完)的那份 state 里有哪些 tab —— 给 afterWrite 的 GC 用,见 onStateWritten。 */
let writingIds: string[] = []
let afterStateWrite: (writtenIds: readonly string[]) => void = () => {}
const writer = createWriter(storePath, () => pending, {
  pretty: false,
  async: true,
  // beforeWrite 和取值在同一个 tick 里(同步档、异步档都是),所以这里记下的就是这次写出去的 tab。
  beforeWrite: () => {
    writingIds = pending ? pending.tabs.map((t) => t.id) : []
  },
  afterWrite: () => afterStateWrite(writingIds)
})

/**
 * selena-state.json **写成功之后**回调一次,带上写下去的那份里有哪些 tab。tab-cold 的 GC 挂在
 * 这上面(store-ipc.ts):盘上的 state 已经不再列某个 tab,才删它的日志文件。
 */
export function onStateWritten(fn: (writtenIds: readonly string[]) => void): void {
  afterStateWrite = fn
}

/**
 * 读盘那一次看到的 state 里**有没有非空的内联 `tabs[].log`** —— 即旧格式、还没跑
 * `scripts/migrate-state-split.mjs`。空数组不算(e2e 种子和很老的存档里有 `log: []`,没东西可丢)。
 */
let inlineLogsOnDisk = false

function hasInlineLogs(raw: unknown): boolean {
  const tabs = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['tabs'] : null
  if (!Array.isArray(tabs)) return false
  return tabs.some((t) => {
    const log = t && typeof t === 'object' ? (t as Record<string, unknown>)['log'] : null
    return Array.isArray(log) && log.length > 0
  })
}

/**
 * 盘上是不是还没迁移的旧格式。index.ts 启动时问一次,是就提示跑迁移脚本并退出 ——
 * **这里不迁移**(迁移是一次性脚本,不进 Selena 的逻辑)。不退出的后果是数据丢失:
 * coerce 不认 log,第一次保存就会拿一份没有日志的 state 把旧文件盖掉。
 */
export function stateHasInlineLogs(): boolean {
  loadState()
  return inlineLogsOnDisk
}

/** Read persisted state, or safe defaults if absent/corrupt. Prefers the not-yet-flushed
 *  `pending` write (set synchronously by saveState) so a just-saved change is visible
 *  immediately — before the ~250ms debounced disk write — with no read-after-write race. */
export function loadState(): PersistedState {
  if (pending) return pending
  return readJson(storePath(), (raw) => {
    inlineLogsOnDisk = hasInlineLogs(raw)
    return coerce(raw)
  })
}

/** Persist `raw` (untrusted — coerced first). Debounced ~250ms, flushed on quit. */
export function saveState(raw: unknown): void {
  pending = coerce(raw)
  // Shortcut changes apply immediately (the router reads this cache per keystroke).
  kbCache = { ...defaultKeybindings(process.platform), ...pending.keybindings }
  // 前缀空间同理 —— 漏了这一行,用户改完后续键要重启才生效。
  leaderCache = mergeLeaderKeys(pending.leaderKeys ?? {})
  writer.schedule()
}
