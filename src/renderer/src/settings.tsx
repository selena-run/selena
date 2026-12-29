/* eslint-disable max-lines -- 拆分计划见 设计文档 P2-2 / P3-3 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { EDITOR_FONT_MAX, EDITOR_FONT_MIN, formatSignature, imageIdUrl } from './ui-shared'
import { useEscClose } from './floater'
import { useEmacsPaging } from './emacs-scroll'
import { listNavKey, moveActive } from './list-nav'
import { RemoteSettings } from './phone-settings'
import { UsageReport } from './usage-view'
import type { UsageSource } from '../../shared/usage-detail'
import { LogsView } from './logs-view'
import { ICON_THEMES } from './icons'
import type { RawLogEntry } from '../../shared/agent'
import { formatBuildStamp, type BuildStamp } from '../../shared/build-stamp'
import type { HangerChoice, KeybindAction, MdPreviewMode, MotionChoice, PreviewColorMode, SkinId, TabStyle, ThemeChoice } from '../../shared/store'
import { defaultKeybindings } from '../../shared/store'
import { HTML_PREVIEW_MODES, MD_PREVIEW_MODES } from './editor/preview-theme'
import { findSkin, skinCatalog, skinsSnapshot, type SkinMode } from './skins'
import { isUsableSkinEntry, type SkinCatalogEntry } from '../../shared/skin-plugin'
import { CN_CITIES } from '../../shared/cn-cities'
import { matchesWords } from '../../shared/pinyin'
import type { PluginPanelView } from '../../shared/plugins'
import type { Tab } from './chat-types'
import { MeetingClockSettings } from './meeting-clock-settings'
import { Segmented } from './settings-controls'
import { fieldId } from './settings-shared'
import { creatableRuntimes, engineLabel } from '../../shared/engines'
import { VoiceSettings } from './voice-settings'
import { IntegSettingsPage, useIntegrationInfos, usePluginsLostWithHost, withStoppedPages } from './integrations'
import { integCat, isIntegCat, settingsTable, type CoreCat, type SettingsCat, type SettingsJump } from './settings-table'
export type { SettingsJump } from './settings-table'
import { PluginsSettings } from './plugins-settings'
import { McpSettings } from './mcp-settings'
import { AuditView, CapabilitiesOverview, StallWatchdogView } from './audit-view'
import { HarnessSettings } from './harness-settings'
import { LspSettings } from './lsp-settings'
import { UserAgentsPanel, UserCommandsPanel, UserHooksPanel, ToolPolicyPanel, UserSkillsPanel, AgentShellPanel } from './user-agents-settings'
import { LearnedSkillsPanel, MemorySettings, RememberedSecretsPanel } from './memory-settings'
import { ShortcutSettings, LeaderSettings, TabNumberSettings, TerminalMetaSettings } from './shortcut-settings'
import { ModelSettings } from './model-settings'
import { TaskWorkflowSettings, TagSettings, TaskAutoTagSettings, TaskProjectSettings, TaskPlanRulesSettings } from './tasks-settings'
import { ButlerSettings, HangerSettings } from './butler-settings'
import { ProfileSettings } from './profile-settings'
import { useMyName } from './use-profile'
import { chatelaineTagline } from '../../shared/profile'

const THEME_OPTIONS: Array<{ id: ThemeChoice; name: string }> = [
  { id: 'auto', name: '跟随系统' },
  { id: 'light', name: '浅色' },
  { id: 'dark', name: '深色' }
]

/** 当前 skin 支持哪些明暗态(见 skins/index.ts 的 SkinManifest.modes)——「外观主题」的
 *  浅色/深色按钮据此置灰(设计文档 §3 取舍②、§15 ⑤)。'auto' 不是一个具体态,
 *  不受这张表控制,只在 hint 里提醒「可能被强制」。 */
/**
 * 风格包下面的说明行(皮肤插件化 §5.1):用不了的插件皮**不让它默默消失** —— 列出来、写明原因;
 * 存档里选的正是其中一套时,说清楚「现在按 Selena 显示,插件恢复后自动换回」。
 * 能用的插件皮已经在上面那排按钮里,这里只标一句它来自哪个插件。
 */
function PluginSkinNotes({ skinId }: { skinId: SkinId }): React.JSX.Element | null {
  const snap = skinsSnapshot()
  const entries = snap?.entries ?? []
  const why = (e: SkinCatalogEntry): string =>
    e.unavailable ?? e.problems.map((p) => `${p.gate}${p.line ? ` 第 ${p.line} 行` : ''}:${p.message}`).join(';')
  const down = entries.filter((e) => !isUsableSkinEntry(e))
  const mine = entries.find((e) => e.skin.id === skinId)
  const fellBack = findSkin(skinId).id !== skinId
  if (!down.length && !fellBack && !entries.length && !snap?.disabled) return null
  return (
    <div className="settings__skin-notes">
      {snap?.disabled && (
        <span className="settings__hint">
          {snap.disabled === 'no-plugins' ? '安全模式(SELENA_NO_PLUGINS=1):插件皮都不加载。' : 'SELENA_NO_PLUGIN_SKINS=1:插件皮都不加载。'}
        </span>
      )}
      {fellBack && (
        <span className="settings__hint" data-skin-fallback={skinId}>
          你选的「{mine?.skin.name ?? skinId}」现在用不了{mine ? `(${why(mine)})` : '(提供它的插件不在了)'},先按 Selena 显示;插件恢复后自动换回。
        </span>
      )}
      {entries
        .filter((e) => isUsableSkinEntry(e))
        .map((e) => (
          <span key={`ok-${e.plugin.id}-${e.skin.id}`} className="settings__hint">
            「{e.skin.name}」来自外观插件「{e.plugin.name}」。
          </span>
        ))}
      {down
        .filter((e) => e !== mine || !fellBack)
        .map((e) => (
          <span key={`down-${e.plugin.id}-${e.skin.id}`} className="settings__hint" data-skin-unavailable={e.skin.id}>
            「{e.skin.name}」(插件「{e.plugin.name}」)用不了:{why(e)}
          </span>
        ))}
    </div>
  )
}

function skinModes(id: SkinId): SkinMode[] {
  return findSkin(id).modes
}

// html / md 预览配色的档位清单在 editor/preview-theme.tsx(工具栏那颗「预览配色」和这里共用一份,
// 名字和顺序两处必须一致 —— 不然同一档在设置里叫一个名、在工具栏上叫另一个名)。

// File-change diff-block palette — 'auto' follows the app theme; the others pin it. Default dark.
const DIFF_THEME_OPTIONS: Array<{ id: ThemeChoice; name: string }> = [
  { id: 'dark', name: '深色' },
  { id: 'light', name: '浅色' },
  { id: 'auto', name: '跟随界面' }
]

/** 动效强度三档。语义与边界见 shared/store.ts 的 `MotionChoice`。 */
const MOTION_OPTIONS: Array<{ id: MotionChoice; name: string; desc: string }> = [
  {
    id: 'full',
    name: '完整',
    desc: '转场按设计的节奏走 —— 浮层淡入、面板推开、标签换位都看得见过程。'
  },
  {
    id: 'reduced',
    name: '减弱',
    desc: '所有转场时长砍半。还读得出「从哪来到哪去」,但几乎不占时间 —— 键盘操作多的时候选这一档。'
  },
  {
    id: 'off',
    name: '关闭',
    desc: '转场全部变成瞬时。注意:转圈、脉冲这类「正在进行」的指示不受影响 —— 它们停下来会读成卡死,而那正是它们要否认的事。'
  }
]

/** 标签条样式 —— 五档,对话标签条与右侧面板标签条**一起**跟着变(两条共用一套 CSS)。
 *  `desc` 是选中后显示在下面那一行:说的是**这一档的代价**,不是它长什么样(长什么样看一眼就知道,
 *  代价才是选之前想知道的)。CSS 在 styles.css 末段。 */
const TAB_STYLE_OPTIONS: Array<{ id: TabStyle; name: string; desc: string }> = [
  {
    id: 'safari',
    name: 'Safari',
    desc: '标签条是一条独立的轨,当前标签是浮起的圆角胶囊、标题居中。最像原生 macOS。代价:标题居中之后,鼠标悬停时出现的关闭键会压住长标题的末尾。'
  },
  {
    id: 'chrome',
    name: 'Chrome',
    desc: '当前标签底部两侧有外翻圆角,和下面的内容连成一片 —— 唯一能读出「这一片就是这个对话」的一档。非活动标签没有底块,靠轨的底色和竖线区分。'
  },
  {
    id: 'firefox',
    name: 'Firefox',
    desc: '介于前两者之间:轨是独立的,当前标签是浮起的圆角矩形、标题左对齐。最省心的一档 —— 宽度不随任何状态变。'
  },
  {
    id: 'editor',
    name: '编辑器',
    desc: 'VS Code / Xcode 风:方角、零间隙、当前标签顶部一条强调线。同样宽度能塞进最多标签。代价:直角和界面其他地方的圆角不是一路。'
  },
  {
    id: 'underline',
    name: '下划线',
    desc: '没有色块,只有一条线跟着当前标签走,视觉噪音最低。代价:它不太像「能关掉的标签」—— 关闭键挂在一段没有边界的文字上。'
  }
]

/** 右侧这一页(或其中一节)里能操作的第一个控件。`tabindex="-1"` 的是程序落点,不算。 */
const CONTROL =
  'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), a[href], [tabindex="0"]'

export function SettingsView({
  homepage,
  onSave,
  skinId,
  onSkin,
  theme,
  onTheme,
  previewTheme,
  onPreviewTheme,
  mdPreviewTheme,
  onMdPreviewTheme,
  diffTheme,
  onDiffTheme,
  iconThemeId,
  onIconTheme,
  backgroundImageId,
  onPickBackground,
  onClearBackground,
  backgroundTransparency,
  onBackgroundTransparency,
  keybindings,
  onKeybindings,
  leaderKeys,
  onLeaderKeys,
  leaderEnabled,
  onLeaderEnabled,
  showTabNumbers,
  onShowTabNumbers,
  tabStyle,
  onTabStyle,
  motion,
  onMotion,
  ambientDeco,
  onAmbientDeco,
  presetTags,
  onPresetTags,
  taskAutoTag,
  onTaskAutoTag,
  editorAutoSave,
  onEditorAutoSave,
  editorFontSize,
  onEditorFontSize,
  editorWordWrap,
  onEditorWordWrap,
  allowLocationWeather,
  onAllowLocationWeather,
  weatherCity,
  onWeatherCity,
  defaultProjectDir,
  onDefaultProjectDir,
  hanger,
  onHanger,
  jump,
  usageSource,
  onOpenLogin,
  panels,
  onOpenPanel,
  leaving,
  onClose
}: {
  homepage: string
  onSave: (v: string) => void
  /** 风格包(skin,见 设计文档)。选项来自 skins/index.ts 的目录(内置 + 能用的插件皮)。
   *  这是**存档里的值**:插件皮此刻用不了时它仍是那个 id,界面按 Selena 画(见下面的说明行)。 */
  skinId: SkinId
  onSkin: (id: SkinId) => void
  theme: ThemeChoice
  onTheme: (t: ThemeChoice) => void
  previewTheme: PreviewColorMode
  onPreviewTheme: (t: PreviewColorMode) => void
  mdPreviewTheme: MdPreviewMode
  onMdPreviewTheme: (t: MdPreviewMode) => void
  diffTheme: ThemeChoice
  onDiffTheme: (t: ThemeChoice) => void
  iconThemeId: string
  onIconTheme: (id: string) => void
  backgroundImageId: string
  onPickBackground: () => void
  onClearBackground: () => void
  backgroundTransparency: number
  onBackgroundTransparency: (v: number) => void
  keybindings: Partial<Record<KeybindAction, string>>
  onKeybindings: (next: Partial<Record<KeybindAction, string>>) => void
  /** 前缀键之后按哪一记(action → 裸键)。只存覆盖,默认表在 shared/leader.ts。 */
  leaderKeys: Partial<Record<KeybindAction, string>>
  onLeaderKeys: (next: Partial<Record<KeybindAction, string>>) => void
  /** 前缀键整个功能开不开。关掉 = 主进程连那一记都不拦(所以它落盘,不在 localStorage)。 */
  leaderEnabled: boolean
  onLeaderEnabled: (v: boolean) => void
  /** 「始终显示标签编号」——关掉时编号只在按住修饰键那一刻浮现(见 tab-numbers.tsx)。 */
  showTabNumbers: boolean
  onShowTabNumbers: (v: boolean) => void
  /** 两条标签条(对话 / 右侧面板)的样式,五档。见 TAB_STYLE_OPTIONS。 */
  tabStyle: TabStyle
  onTabStyle: (v: TabStyle) => void
  /** 转场动效的强度,三档。见 MOTION_OPTIONS 与 shared/store 的 MotionChoice。 */
  motion: MotionChoice
  onMotion: (v: MotionChoice) => void
  /**
   * 会话区背景的**氛围装饰层**。和上面 `motion` 是两件事:`motion` 管"操作的反馈动画",
   * 这一条管"没人操作时背景自己在动"的纯装饰。默认关,落成 `:root[data-deco]`。
   */
  ambientDeco: boolean
  onAmbientDeco: (v: boolean) => void
  presetTags: string[]
  onPresetTags: (next: string[]) => void
  /** 待办的语义自动标签开不开。和 presetTags 是两条独立链路 —— 见 shared/store.ts 的头注。 */
  taskAutoTag: boolean
  onTaskAutoTag: (next: boolean) => void
  editorAutoSave: boolean
  onEditorAutoSave: (v: boolean) => void
  editorFontSize: number
  onEditorFontSize: (v: number) => void
  editorWordWrap: boolean
  onEditorWordWrap: (v: boolean) => void
  allowLocationWeather: boolean
  onAllowLocationWeather: (v: boolean) => void
  weatherCity: { name: string; code: string } | null
  onWeatherCity: (v: { name: string; code: string } | null) => void
  /** 新建项目卡(H4i)「本机 create」分支的默认存放目录。null = 没配,走老路。 */
  defaultProjectDir: string | null
  onDefaultProjectDir: (v: string | null) => void
  hanger: HangerChoice
  onHanger: (v: HangerChoice) => void
  /**
   * 打开时直接落到哪一节。**外面那些"去设置里改这个"的入口都该带上它** ——
   * 把人扔在「通用」页上让他自己去十几页里找,是把已经知道的答案又藏了一遍。
   */
  jump?: SettingsJump
  /** 「用量」那页先看哪个引擎的:当前项目用的那个。 */
  usageSource: UsageSource
  /** 打开应用自己的登录框(登录不归命令行管的引擎用它)。 */
  onOpenLogin: () => void
  /** 当前项目的插件面板(在「日常」是空的),插件详情页上那颗「在当前项目打开」用。 */
  panels?: readonly PluginPanelView[]
  onOpenPanel?: (view: PluginPanelView) => void
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
  onClose: () => void
}) {
  // 带着落点进来就直接开在那一页(不是先画通用页再跳 —— 那会闪一下)。
  const [cat, setCat] = useState<SettingsCat>(jump?.cat ?? 'general')
  /** 只对这一次落地有效:翻去别的页再回来,插件管理从列表开始。 */
  const [landing, setLanding] = useState(jump?.plugin)
  if (landing && cat !== 'plugins') setLanding(undefined)
  const myName = useMyName()
  const [query, setQuery] = useState('')
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  // 设置盖在对话上面:⌃V 翻的是右侧这一页,光标停在搜索框里也一样。
  useEmacsPaging(panelRef, !leaving)
  // 左栏 + 搜索索引 = 核心页表 + 集成自己声明的页 / 条目(settings-table.ts)。
  const infos = useIntegrationInfos()
  // 宿主连崩停掉时,它注销掉的那几页留在左栏当占位(0-11),见 withStoppedPages。
  const lost = usePluginsLostWithHost()
  const table = useMemo(() => settingsTable(withStoppedPages(infos ?? [], lost)), [infos, lost])
  const names = useMemo(() => new Map<SettingsCat, string>(table.pages.map((p) => [p.id, p.name])), [table])
  const catName = (id: SettingsCat): string => names.get(id) ?? ''
  /** 插件 id → 它自己那一页(插件管理页上每行的「设置」按钮用)。没设置卡的插件不在里面。 */
  const pluginPages = useMemo(() => new Map(table.pages.flatMap((p) => (p.integrationId ? [[p.integrationId, p.id] as const] : []))), [table])

  /** 有查询词时,左栏整列换成命中项;`null` = 没在搜,照常显示分类。 */
  const hits = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    // 多个词逐个都要中、不中再试拼音(2026-12-04):之前整串当一个子串,「快捷 输入」这种
    // 两个词的查询、打 `kjj` 找「快捷键」都是空的 —— 而待办、会话那几处早就认拼音了。
    return table.index.filter((it) => matchesWords([it.label, names.get(it.cat) ?? '', it.alias ?? ''], q))
  }, [query, table, names])

  /** 键盘进右侧:`within` 里的第一个控件;一个都没有(纯文字的页)就停在面板上,⌃V / Tab 照样接得上。 */
  const enterPanel = (within: HTMLElement | null = panelRef.current): void => {
    const el = within?.querySelector<HTMLElement>(CONTROL) ?? panelRef.current
    el?.focus({ preventScroll: within !== panelRef.current })
  }

  /**
   * 跳到命中项:切页 → 等这一页渲染出来 → 滚到那一节并闪一下。
   *
   * 两个 rAF 而不是一个:第一帧 React 才提交新页的 DOM,第二帧布局才算完 ——
   * 只等一帧的话 `scrollIntoView` 会滚到还没定位好的位置。
   *
   * ⚠️ 之后还要**在一个短窗口里反复找**,不是"两帧没找到就算了":有几页的字段要等
   * 异步取数回来才渲染(手机那页在 `remote.status()` 回来之前整页只有「读取中…」),
   * 而那正是最需要跳准的一页 —— 药丸上的「设置…」就是奔着它去的。超时就只切页。
   *
   * `enter` = 键盘跟着进那一节。从命中列表跳过去时必须跟:列表随查询词一起清掉了,焦点不接走就掉在
   * body 上。先停在面板上占住,那一节画出来再进去;等的工夫里人已经点去别处就不抢。
   * 带着落点**打开**设置时不跟 —— 那时光标停在搜索框里;落点自己写了 `enter` 的才跟。
   */
  const jumpTo = (hit: SettingsJump, enter = true): void => {
    setCat(hit.cat)
    setLanding(hit.plugin)
    setQuery('')
    const id = hit.domId ?? (hit.anchor ? fieldId(hit.anchor) : undefined)
    if (enter) panelRef.current?.focus({ preventScroll: true })
    const deadline = Date.now() + 1500
    const tryScroll = (): void => {
      const el = id ? panelRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`) : panelRef.current
      if (!el) {
        if (Date.now() < deadline) requestAnimationFrame(tryScroll)
        return
      }
      if (enter && document.activeElement === panelRef.current) enterPanel(el)
      if (!id) return
      el.scrollIntoView({ block: 'start', behavior: 'auto' })
      el.classList.remove('is-found')
      // 强制重排,否则连着搜同一项时动画不会重放。
      void el.offsetWidth
      el.classList.add('is-found')
    }
    requestAnimationFrame(() => requestAnimationFrame(tryScroll))
  }

  // 带着落点开进来时跳一次;开着的时候又来一个新落点(点了通知)也跳。
  useEffect(() => {
    if (jump) jumpTo(jump, !!jump.enter)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump])
  /** 核心页画什么。按 CoreCat 穷举:settings-table.ts 里加了一页、这里没加 case,编译不过。 */
  const corePanel = (c: CoreCat): React.ReactNode => {
    switch (c) {
      case 'general':
        return (
          <>
            <ProfileSettings />

            <div className="settings__field" id={fieldId('homepage')}>
              <span className="settings__label">个人主页</span>
              <span className="settings__hint">
                点击左上角「Selena」时打开。可填你的网站或常用页面;本地地址(localhost)会在右侧预览里打开,其它在内置浏览器打开。
              </span>
              <input
                className="settings__input"
                type="text"
                placeholder="https://example.com 或 http://localhost:3000"
                value={homepage}
                onChange={(e) => onSave(e.target.value)}
                onBlur={(e) => onSave(e.target.value.trim())}
              />
            </div>

            <div className="settings__field" id={fieldId('inspiration')}>
              <span className="settings__label">每日灵感</span>
              <span className="settings__hint">
                欢迎页的示例每天由 AI 现场生成,会结合日期、星期、节日节气。开启后还会用一次城市级的粗略定位查当地天气,让建议更应景。仅用于生成当天示例,不保存也不上传任何位置信息;关闭则只按日期生成。
              </span>
              <label className="mcp__flag">
                <input
                  type="checkbox"
                  checked={allowLocationWeather}
                  onChange={(e) => onAllowLocationWeather(e.target.checked)}
                />
                <span>根据位置和天气生成每日建议(推荐开启)</span>
              </label>
            </div>

            <div className="settings__field" id={fieldId('weather')}>
              <span className="settings__label">天气城市</span>
              <span className="settings__hint">
                新标签页会显示今天的天气。默认按网络自动定位;如果你用了 VPN,自动定位可能不准——
                在这里手动选一个城市就固定用它,不受 VPN 影响。
              </span>
              <select
                className="settings__input"
                value={weatherCity?.code ?? ''}
                onChange={(e) => {
                  const code = e.target.value
                  const hit = CN_CITIES.find((c) => c.code === code)
                  onWeatherCity(hit ? { name: hit.name, code: hit.code } : null)
                }}
              >
                <option value="">自动(按网络定位)</option>
                {CN_CITIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="settings__field" id={fieldId('default-project-dir')}>
              <span className="settings__label">默认项目存放目录</span>
              <span className="settings__hint">
                「新建项目」卡里选本机新建时,默认建在这个目录下面(还能在那张卡里单独换一次,不影响这里的设置)。不配就还是老路——建在 Selena 自己的目录里。
              </span>
              <div className="npd__dirpick">
                <span className="npd__path npd__path--inline" title={defaultProjectDir ?? ''}>
                  {defaultProjectDir ?? '未设置(建在 Selena 自己的目录里)'}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => {
                    void window.api.harness.pickLocalParent('选一个目录,新建项目默认放在它下面').then((dir) => {
                      if (dir) onDefaultProjectDir(dir)
                    })
                  }}
                >
                  {defaultProjectDir ? '更换目录…' : '选择目录…'}
                </button>
                {defaultProjectDir && (
                  <button type="button" className="btn btn--ghost" onClick={() => onDefaultProjectDir(null)}>
                    清除
                  </button>
                )}
              </div>
            </div>
          </>
        )
      case 'appearance':
        return (
          <>
            <div className="settings__field" id={fieldId('skin')}>
              <span className="settings__label">风格包</span>
              <span className="settings__hint">
                整体视觉——不只是配色,圆角/描边/投影/字体这些几何细节也一起换。
                {skinModes(skinId).length < 2 && '当前这一档只做单一明暗态,下面「外观主题」的按钮据此置灰。'}
              </span>
              <Segmented label="风格包" value={skinId}>
                {skinCatalog().map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    role="radio"
                    aria-checked={skinId === s.id}
                    className={`segmented__btn${skinId === s.id ? ' is-active' : ''}`}
                    onClick={() => onSkin(s.id)}
                  >
                    {s.name}
                  </button>
                ))}
              </Segmented>
              <PluginSkinNotes skinId={skinId} />
            </div>

            <div className="settings__field" id={fieldId('theme')}>
              <span className="settings__label">外观主题</span>
              <span className="settings__hint">
                「跟随系统」随你的操作系统深浅色自动切换;也可锁定为浅色或深色。
                {!skinModes(skinId).includes('light') &&
                  '当前风格包只做夜篇,「浅色」按钮已置灰;「跟随系统」在浅色系统下也会被强制显示为深色。'}
              </span>
              <Segmented label="外观主题" value={theme}>
                {THEME_OPTIONS.map((o) => {
                  // 单态 skin(今天只有像素)连「跟随系统」也不给选——不是只挡具体的
                  // 浅色/深色两颗。「跟随系统」暗示"会跟着 OS 变",而单态 skin 压根
                  // 不会变,继续留着可选只会让人以为选中了却看不出区别,真机上还实测出过
                  // 「界面显示异常」(用户反馈,原因还没查清楚,先按用户的判断直接收口)。
                  const modes = skinModes(skinId)
                  const disabled = modes.length < 2 && o.id !== modes[0]
                  return (
                    <button
                      key={o.id}
                      type="button"
                      role="radio"
                      aria-checked={theme === o.id}
                      disabled={disabled}
                      className={`segmented__btn${theme === o.id ? ' is-active' : ''}`}
                      onClick={() => onTheme(o.id)}
                    >
                      {o.name}
                    </button>
                  )
                })}
              </Segmented>
            </div>

            <div className="settings__field" id={fieldId('tab-style')}>
              <span className="settings__label">标签条样式</span>
              <span className="settings__hint">
                对话标签条和右侧面板(代码 / 待办 / 预览)那条<b>一起</b>跟着变 —— 它们是同一套样式。
              </span>
              <Segmented label="标签条样式" value={tabStyle}>
                {TAB_STYLE_OPTIONS.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={tabStyle === o.id}
                    className={`segmented__btn${tabStyle === o.id ? ' is-active' : ''}`}
                    onClick={() => onTabStyle(o.id)}
                  >
                    {o.name}
                  </button>
                ))}
              </Segmented>
              {/* 选中那一档的**代价**。放在按钮下面而不是塞进 hint:五档的说明加起来是一大段,
                  而人一次只需要看自己选中的那一句。 */}
              <span className="settings__hint">
                {TAB_STYLE_OPTIONS.find((o) => o.id === tabStyle)?.desc ?? ''}
              </span>
            </div>

            <div className="settings__field" id={fieldId('motion')}>
              <span className="settings__label">动效</span>
              <span className="settings__hint">
                界面切换时的过渡:浮层出入场、面板开合、视图切换、标签换位。
              </span>
              <Segmented label="动效" value={motion}>
                {MOTION_OPTIONS.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={motion === o.id}
                    className={`segmented__btn${motion === o.id ? ' is-active' : ''}`}
                    onClick={() => onMotion(o.id)}
                  >
                    {o.name}
                  </button>
                ))}
              </Segmented>
              <span className="settings__hint">{MOTION_OPTIONS.find((o) => o.id === motion)?.desc ?? ''}</span>
              {/* ⚠️ 这两条边界必须写出来,不能让人自己去发现 —— 一个"关了但还在动"的开关
                  比没有这个开关更糟。 */}
              <span className="settings__hint">
                有两处例外:<b>助理面板</b>开合(弹出/收起)、以及顶篷/绳身的落下摆动会跟着这里走,
                但面板里持续跑着的几个指示灯(办事时的扫光、头像/麦克风脉冲、光标闪等)是单独逐帧调过的一套,
                只跟随系统的「减弱动态效果」,这里选「关闭」也停不住它们;
                系统那个设置本身也一直生效,打开它等同于这里选「关闭」。
              </span>
            </div>

            <div className="settings__field" id={fieldId('ambient-deco')}>
              <span className="settings__label">环境装饰</span>
              <span className="settings__hint">
                对话区背景里那层<b>没人操作时自己在动</b>的装饰(由外观插件提供,比如缓慢飘过的光带;用的皮没有就什么都不显示)。
                它和上面的「动效」是两件事 —— 动效管的是你点一下之后界面怎么过渡,这一条管的是界面<b>闲着的时候</b>动不动。
                默认关闭:它一直在跑,对着屏幕写东西的时候余光里会有东西一直飘。
              </span>
              <label className="mcp__flag">
                <input
                  type="checkbox"
                  checked={ambientDeco}
                  onChange={(e) => onAmbientDeco(e.target.checked)}
                />
                <span>开启环境装饰(默认关闭)</span>
              </label>
              <span className="settings__hint">
                换成别的皮肤时这个开关不会有任何效果(其它皮没有挂装饰层),但它记住的值不会丢。
                系统的「减弱动态效果」、以及上面「动效 → 关闭」,都会让这层装饰直接不出现 ——
                它不像忙态指示那样载着信息,冻成一道停在半空不动的光反而像渲染出错。
              </span>
            </div>

            <div className="settings__field" id={fieldId('diff-theme')}>
              <span className="settings__label">文件改动 diff 块</span>
              <span className="settings__hint">
                对话里 AI 修改文件时展示的红绿对比块(以及点开后的大图对比)的配色。默认「深色」——即使界面是浅色,diff
                也保持深色底,更像终端里的代码对比;手账风格包默认「跟随」。也可选浅色或跟随界面,手动选过之后换风格包不再改它。右侧代码 tab 里的对比不受这里影响,始终跟随界面主题。
              </span>
              <Segmented label="文件改动 diff 块主题" value={diffTheme}>
                {DIFF_THEME_OPTIONS.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={diffTheme === o.id}
                    className={`segmented__btn${diffTheme === o.id ? ' is-active' : ''}`}
                    onClick={() => onDiffTheme(o.id)}
                  >
                    {o.name}
                  </button>
                ))}
              </Segmented>
            </div>

            <div className="settings__field" id={fieldId('preview-theme')}>
              <span className="settings__label">html 预览配色</span>
              <span className="settings__hint">
                右侧面板里预览 <code>.html</code> 文档用的深浅色——那是文档自己的网页,不套 Selena 的风格包。
                「跟随皮肤」是<b>跟着当前皮肤</b>走:浏览器把外层页面的深浅色传给内嵌文档,所以深色皮下,
                一份「自动跟随深浅」的文档一进预览就变深色,哪怕你的系统是浅色。「原生」截断这层继承、
                改跟<b>系统</b>走,和在浏览器里直接打开这份文件看到的一样;锁成浅色/深色则不论皮肤和系统。
                「皮肤配色」在深浅之外再叠一层——尽量把预览洗成当前皮肤的具体颜色,不只是深浅二元。它是<b>洗色调</b>,
                不是重新画:文档自己的图片、语法高亮块的对比度会跟着被压低,达不到 md 预览那种逐元素精确着色。
                这里是默认档;预览工具栏上那颗半圆按钮可以给单个文件另选一档。
              </span>
              <Segmented label="html 预览配色" value={previewTheme}>
                {HTML_PREVIEW_MODES.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={previewTheme === o.id}
                    className={`segmented__btn${previewTheme === o.id ? ' is-active' : ''}`}
                    onClick={() => onPreviewTheme(o.id)}
                  >
                    {o.name}
                  </button>
                ))}
              </Segmented>
            </div>

            <div className="settings__field" id={fieldId('md-preview-theme')}>
              <span className="settings__label">md 预览配色</span>
              <span className="settings__hint">
                右侧面板里渲染 <code>.md</code> 用的配色。默认「跟随皮肤」:正文、代码块、mermaid 图都按当前皮肤逐元素着色。
                「浅色纸面」/「深色」是一张和皮肤无关的固定纸(GitHub 浅色 / 深色那两套),适合要对照别处排版、
                或者皮肤颜色太重读长文累的时候。这里是默认档;预览工具栏上那颗半圆按钮可以给单个文件另选一档。
              </span>
              <Segmented label="md 预览配色" value={mdPreviewTheme}>
                {MD_PREVIEW_MODES.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={mdPreviewTheme === o.id}
                    className={`segmented__btn${mdPreviewTheme === o.id ? ' is-active' : ''}`}
                    onClick={() => onMdPreviewTheme(o.id)}
                  >
                    {o.name}
                  </button>
                ))}
              </Segmented>
            </div>

            <div className="settings__field" id={fieldId('icon-theme')}>
              <span className="settings__label">文件图标</span>
              <span className="settings__hint">文件树和项目切换器使用的图标风格。</span>
              <Segmented label="文件图标主题" value={iconThemeId}>
                {ICON_THEMES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={iconThemeId === t.id}
                    className={`segmented__btn${iconThemeId === t.id ? ' is-active' : ''}`}
                    onClick={() => onIconTheme(t.id)}
                  >
                    {t.name}
                  </button>
                ))}
              </Segmented>
            </div>

            <div className="settings__field" id={fieldId('background')}>
              <span className="settings__label">背景图片</span>
              <span className="settings__hint">
                给整个窗口铺一张壁纸;对话和预览面板会半透明地叠在上面。选一张浅色/低对比度的图,文字更清楚。
              </span>
              <div className="bgpick">
                <div
                  className={`bgpick__preview${backgroundImageId ? ' has-image' : ''}`}
                  style={
                    backgroundImageId
                      ? { backgroundImage: `url("${imageIdUrl(backgroundImageId)}")` }
                      : undefined
                  }
                  aria-hidden="true"
                >
                  {!backgroundImageId && <span className="bgpick__empty">未设置</span>}
                </div>
                <div className="bgpick__actions">
                  <button type="button" className="btn btn--ghost" onClick={onPickBackground}>
                    {backgroundImageId ? '更换图片…' : '选择图片…'}
                  </button>
                  {backgroundImageId && (
                    <button type="button" className="btn btn--ghost" onClick={onClearBackground}>
                      移除
                    </button>
                  )}
                </div>
              </div>
              {backgroundImageId && (
                <label className="bgpick__slider">
                  <span className="bgpick__slider-head">
                    <span>壁纸透明度</span>
                    <span className="bgpick__slider-val">{backgroundTransparency}%</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={backgroundTransparency}
                    onChange={(e) => onBackgroundTransparency(Number(e.target.value))}
                    aria-label="壁纸透明度"
                  />
                  <span className="settings__hint">
                    往左拖(数值越小)壁纸越清晰;往右拖越淡、越像毛玻璃,文字更清楚。
                  </span>
                </label>
              )}
            </div>

          </>
        )
      case 'editor':
        return (
          <>
            <div className="settings__field" id={fieldId('autosave')}>
              <span className="settings__label">代码编辑器</span>
              <span className="settings__hint">
                自动保存:停止输入约 1 秒后自动写入文件。关闭后,切换文件遇到未保存的改动会先询问。无论开关,如果 AI
                在你编辑期间也改了同一个文件,保存时会提示你选择保留哪一份。
              </span>
              <label className="mcp__flag">
                <input type="checkbox" checked={editorAutoSave} onChange={(e) => onEditorAutoSave(e.target.checked)} />
                <span>自动保存(推荐开启)</span>
              </label>
            </div>

            <div className="settings__field" id={fieldId('editor-display')}>
              <span className="settings__label">显示</span>
              <label className="bgpick__slider">
                <span className="bgpick__slider-head">
                  <span>字号</span>
                  <span className="bgpick__slider-val">{editorFontSize}px</span>
                </span>
                <input
                  type="range"
                  min={EDITOR_FONT_MIN}
                  max={EDITOR_FONT_MAX}
                  step={1}
                  value={editorFontSize}
                  onChange={(e) => onEditorFontSize(Number(e.target.value))}
                  aria-label="代码字号"
                />
                <span className="settings__hint">代码、对比改动和对话里的技术卡片都会跟着变。</span>
              </label>
              <label className="mcp__flag">
                <input type="checkbox" checked={editorWordWrap} onChange={(e) => onEditorWordWrap(e.target.checked)} />
                <span>自动换行(长行折到下一行,不用左右滚)</span>
              </label>
            </div>
          </>
        )
      case 'input':
        return (
          <>
            <ShortcutSettings
              overrides={keybindings}
              onChange={onKeybindings}
              leaderKeys={leaderKeys}
              onLeaderKeys={onLeaderKeys}
            />
            {/* 三件是同一条线:改键 → 让键看得见 → 让编号看得见。 */}
            <LeaderSettings
              enabled={leaderEnabled}
              onEnabled={onLeaderEnabled}
              leaderSig={
                formatSignature(
                  { ...defaultKeybindings(window.api.platform), ...keybindings }['leader'],
                  window.api.platform === 'darwin'
                ) || '未绑定'
              }
            />
            <TabNumberSettings showTabNumbers={showTabNumbers} onShowTabNumbers={onShowTabNumbers} />
            <TerminalMetaSettings />
            <VoiceSettings />
          </>
        )
      case 'butler':
        return (
          <>
            <ButlerSettings />
            <HangerSettings hanger={hanger} onHanger={onHanger} />
          </>
        )
      /* 待办 = 状态流 + 标签 + 到点自动计时。后者改的是待办的计时与完成状态,
          只是由日历会议触发 —— 归页看"改的是什么",不看"谁触发它"。 */
      case 'tasks':
        return (
          <>
            <TaskWorkflowSettings />
            <TaskProjectSettings />
            <TaskPlanRulesSettings />
            <TaskAutoTagSettings on={taskAutoTag} onChange={onTaskAutoTag} />
            <TagSettings tags={presetTags} onChange={onPresetTags} />
            <MeetingClockSettings />
          </>
        )
      /* 记忆的两层放一页:语义记忆(她记住的事实)+ 沉淀的技能(她写下的操作手册)。 */
      case 'memory':
        return (
          <>
            <MemorySettings />
            <LearnedSkillsPanel />
            <RememberedSecretsPanel />
          </>
        )
      case 'model':
        return <ModelSettings onOpenLogin={onOpenLogin} />
      case 'lsp':
        return <LspSettings />
      case 'harness':
        return <HarnessSettings />
      /* 「扩展」这一页底下是五节**并列独立**的配置,不是 MCP 服务器管理下面挂的子项——
          只是历史上都揉进一个 `McpSettings` 组件、共用一个 `settings__field`,DOM 和视觉
          上都在暗示"技能/子代理/命令/hooks/工具白名单是 MCP 的从属",其实它们跟"配没配
          MCP 服务器"没有任何关系,各自独立生效。拆成五个平级的 `settings__field` 兄弟节点。 */
      case 'mcp':
        return (
          <>
            <McpSettings />
            <UserSkillsPanel />
            <UserAgentsPanel />
            <UserCommandsPanel />
            <UserHooksPanel />
            <ToolPolicyPanel />
            <AgentShellPanel />
          </>
        )
      case 'plugins':
        return <PluginsSettings pages={pluginPages} onOpenPage={setCat} {...(landing ? { landing } : {})} {...(panels ? { panels } : {})} {...(onOpenPanel ? { onOpenPanel } : {})} />
      case 'remote':
        return <RemoteSettings />
      /* 用量 = 顶栏那颗 pill 的完整版:token 明细、花在哪、以及口径说明(方案 C)。 */
      case 'usage':
        return <UsageReport initialSource={usageSource} />
      /* 日志 = 主进程那条终端流的结构化版本(打包后没有终端,这里是唯一出口)。 */
      case 'logs':
        return <LogsView />
      /* 诊断 = 只读的现状,不是配置:她现在连着什么、以及权限判定的流水。 */
      case 'diag':
        return (
          <>
            <CapabilitiesOverview />
            <StallWatchdogView />
            <AuditView />
          </>
        )
      case 'about':
        return (
          <div className="settings__field settings__about">
            <div className="settings__about-brand">
              <span className="settings__about-name">Selena</span>
              <span className="settings__about-sub">{chatelaineTagline(myName)}</span>
            </div>
            <span className="settings__hint">
              你自己的开发 + 工作管家:左边和 AI 一起写代码、排查问题,右边是代码、Git 与预览;还有一位助理替你盯着待办、会议,以及你用插件接进来的消息和告警。
            </span>
            <div className="settings__powered">Powered by {creatableRuntimes().map(engineLabel).join(' · ')}</div>
            <span className="settings__hint">
              AI 能力由你选的引擎提供:用哪个就登录哪个,也可以在「设置 → 模型」里填 API key 或网关账号。登录凭据由引擎自己保管,Selena 不采集、不转发;你填的 key 加密存在这台电脑上。
            </span>
            <BuildStampRow />
          </div>
        )
      default:
        return c satisfies never
    }
  }

  /**
   * 左栏的键盘:搜索框、命中列表、分类列表共用这一份(挂在 nav 上)。
   *   ↑↓ / ⌃N ⌃P      搜索框往下进列表;列表里上下走,走到分类就换到那一页;从第一条再往上回搜索框
   *   n / p、`/`      只在列表上认(搜索框里它们是字);`/` 回搜索框
   *   ⏎               命中 → 跳过去(搜索框里 = 第一条);分类 → 进右侧内容
   */
  const onNavKeyDown = (e: React.KeyboardEvent<HTMLElement>): void => {
    // 组字中的 ⏎ 是上屏、↑↓ 是选候选,一律归输入法。
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.settings__navitem')]
    /** -1 = 在搜索框里。 */
    const at = rows.indexOf(e.target as HTMLElement)
    const bare = at >= 0 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey ? e.key : ''
    const nav = listNavKey(e) ?? (bare === 'n' ? 'next' : bare === 'p' ? 'prev' : null)
    if (nav) {
      e.preventDefault()
      if (nav === 'prev' && at <= 0) return searchRef.current?.focus()
      const to = at >= 0 ? moveActive(at, nav, rows.length) : hits ? 0 : Math.max(0, table.pages.findIndex((p) => p.id === cat))
      rows[to]?.focus()
      const page = hits ? undefined : table.pages[to]
      if (page) setCat(page.id)
    } else if (bare === '/') {
      e.preventDefault()
      searchRef.current?.focus()
    } else if (e.key === 'Enter' && (hits || at >= 0)) {
      e.preventDefault() // 不拦的话列表里这一记还会再合成一次点击
      const hit = hits?.[Math.max(at, 0)]
      if (hit) return jumpTo(hit)
      const page = hits ? undefined : table.pages[at]
      if (!page) return
      setCat(page.id)
      requestAnimationFrame(() => enterPanel())
    }
  }

  // Esc closes the dialog (discard), from anywhere — not just the focused input.
  // 走统一的取消链(2026-08-14)。⌃G 也顺带生效。
  // ⚠️ `!leaving`:退场那 0.18s 里它还挂着但已经不是一层了 —— 理由见 useEscClose 上面那段
  //    (原先这里也写着"挂载 = 开着",那句话现在不成立)。
  // ⚠️ 2026-09-21 从一句裸 useCancelable 改成走 useEscClose。**这不只是搬家** —— 这两块
  //    (设置 / 技术信息)本来就在同一个文件里定义着那个 hook 却没用它,于是它们是这一族里
  //    唯独没有焦点归还的两块:关掉设置之后焦点掉在 body 上,底下那块面板的局部键位全哑。
  // ⚠️ 返回的 ref **必须挂到根节点上**,不然焦点归还一次都不会发生(理由见那个 hook 的
  //    @returns:归还发生在退场那一拍,那时焦点还在这块模态自己里面)。
  // 正在搜的时候(焦点在左栏)先清掉查询词,再按一次才关 —— 列表随之没了,所以光标要送回搜索框。
  const onEsc = (): void => {
    if (!query || !searchRef.current?.parentElement?.contains(document.activeElement)) return onClose()
    setQuery('')
    searchRef.current.focus()
  }
  const escRef = useEscClose('settings', onEsc, !leaving)
  return (
    <div
      ref={escRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={onClose}
    >
      <div className="settings settings--split" onClick={(e) => e.stopPropagation()}>
        <div className="settings__head">
          <span className="settings__title">设置</span>
          <button className="settings__x" type="button" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings__main">
          <nav className="settings__nav" aria-label="设置分类" onKeyDown={onNavKeyDown}>
            {/* 打开设置光标就在这儿:十几页里找一项,打字最快。 */}
            <input
              ref={searchRef}
              autoFocus
              className="settings__search"
              type="search"
              placeholder="搜索设置"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="搜索设置"
            />
            {hits ? (
              hits.length === 0 ? (
                <div className="settings__nav-empty empty-state empty-state--sm">没找到「{query.trim()}」</div>
              ) : (
                hits.map((h, n) => (
                  <button
                    key={`${h.cat}:${h.label}:${n}`}
                    type="button"
                    className="settings__navitem settings__navitem--hit"
                    onClick={() => jumpTo(h)}
                  >
                    <span className="settings__hit-label">{h.label}</span>
                    <span className="settings__hit-cat">{catName(h.cat)}</span>
                  </button>
                ))
              )
            ) : (
              table.pages.map((c, i) => (
                <Fragment key={c.id}>
                  {(i === 0 || table.pages[i - 1]?.group !== c.group) && (
                    <div className="settings__navgroup">{c.group}</div>
                  )}
                  <button
                    type="button"
                    className={`settings__navitem${cat === c.id ? ' is-active' : ''}`}
                    onClick={() => setCat(c.id)}
                  >
                    {c.name}
                  </button>
                </Fragment>
              ))
            )}
          </nav>
          <div className="settings__panel" ref={panelRef} tabIndex={-1}>
            {isIntegCat(cat) ? <IntegSettingsPage info={infos?.find((i) => integCat(i.id) === cat)} loading={!infos} hostStopped={!!lost && [...lost].some((id) => integCat(id) === cat)} onOpenPlugins={() => setCat('plugins')} /> : corePanel(cat)}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 关于页最后一行:**这个 app 现在跑的是哪一份源码**(`out/build-stamp.json`)。
 *
 * 为什么要摆在人看得见的地方,而不是只留在启动日志里:要用它的那一刻,你正盯着一个
 * "改了没反应"的界面 —— 让你去翻日志,等于让你在最该省步骤的时候多走三步。点一下就复制,
 * 是为了能直接贴给我对。
 *
 * ⚠️ 取不到(`null`)时**照直说**「不是 build 打的」,不要显示成空白或「—」:
 *    那一档恰恰是最该停下来的一档(产物来路不明),画成空白会被读成"这里没什么信息"。
 */
function BuildStampRow(): React.JSX.Element {
  // undefined = 还没问到(别闪一下"没有版本戳"再变回来);null = 问到了,就是没有。
  const [stamp, setStamp] = useState<BuildStamp | null | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let alive = true
    void window.api.diag.buildStamp().then((s) => {
      if (alive) setStamp(s)
    })
    return () => {
      alive = false
    }
  }, [])

  if (stamp === undefined) return <></>
  const text = formatBuildStamp(stamp)
  return (
    <button
      type="button"
      className="settings__build"
      title="点一下复制 —— 排查「改了没反应」时先对这一行"
      onClick={() => {
        window.api.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }}
    >
      <span className="settings__build-label">版本</span>
      <span className="settings__build-value">{text}</span>
      {copied && <span className="settings__build-copied">已复制</span>}
    </button>
  )
}

/** E17: the「技术信息」overlay — session init facts + the raw SDKMessage
 *  stream (main keeps a per-session ring buffer; deltas excluded). Read-only. */
export function DevInfoView({
  tab,
  leaving,
  onClose
}: {
  tab: Tab
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
  onClose: () => void
}) {
  const [log, setLog] = useState<RawLogEntry[]>([])
  const refresh = (): void => {
    void window.api.agent
      .rawLog(tab.id)
      .then(setLog)
      .catch(() => {})
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(refresh, [tab.id])
  // Esc / ⌃G 关掉 —— 走统一的取消链(2026-08-14)。
  // ⚠️ `!leaving` 的理由见 useEscClose 上面那段(退场期间挂着但不算一层);改走那个 hook
  //    的理由(以前漏了焦点归还)见 SettingsHub 里同一处的注释。
  // ⚠️ 返回的 ref 要挂到根节点上,理由同 SettingsHub 那处。
  const escRef = useEscClose('devinfo', onClose, !leaving)
  const meta = tab.meta
  const rows: Array<[string, string]> = [
    ['Session ID', tab.sessionId ?? '(发出第一条消息后生成)'],
    ['认证来源', meta?.apiKeySource || '—'],
    ['初始化模型', meta?.model || '—'],
    ['工作目录', meta?.cwd || '—'],
    ['Claude Code 版本', meta?.claudeCodeVersion || '—'],
    ['权限模式(init)', meta?.permissionMode || '—'],
    ['当前 model / effort / mode', `${tab.model || 'default'} / ${tab.effort} / ${tab.mode}`],
    ['本会话 tokens', tab.usage ? String(tab.usage.sessionTokens) : '—']
  ]
  return (
    <div
      ref={escRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="技术信息"
      onClick={onClose}
    >
      <div className="settings devinfo" onClick={(e) => e.stopPropagation()}>
        <div className="settings__head">
          <span className="settings__title">技术信息</span>
          <button className="settings__x" type="button" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings__body">
          <div className="settings__field">
            <span className="settings__label">会话元信息</span>
            <table className="devinfo__meta">
              <tbody>
                {rows.map(([k, v]) => (
                  <tr key={k}>
                    <td className="devinfo__k">{k}</td>
                    <td className="devinfo__v">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="settings__field">
            <div className="devinfo__loghead">
              <span className="settings__label">原始 SDK 消息(最近 {log.length} 条;不含逐 token 流式事件)</span>
              <button className="btn btn--ghost" type="button" onClick={refresh}>
                刷新
              </button>
            </div>
            <div className="devinfo__log">
              {log.length === 0 ? (
                <div className="devinfo__empty empty-state">还没有消息 — 这个对话发过消息后再来看。</div>
              ) : (
                log.map((e, i) => (
                  <div className="devinfo__entry" key={i}>
                    <span className="devinfo__ts">{new Date(e.ts).toLocaleTimeString()}</span>
                    <code className="devinfo__json">{e.json}</code>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
