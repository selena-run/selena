// 主要从 M-x 叫的那几条命令(名单在 shared/store.ts 的 MX_COMMANDS)。
//
// 每一条都是界面上已经有的动作 —— 设置页的开关、历史栏里的改名、输入框旁边的停止键、「需要你关注」
// 的静音 —— 换了个用键盘说名字就能叫到的入口。所以这里不自己存状态:现在是什么、改完写到哪儿,
// 都由调用方递进来,跟鼠标点的是同一份。
//
// 每条都回一句话:从 M-x 按出来的东西,人看着的是底栏,不是设置页上那颗按钮。

import type { PluginPanelView } from '../../shared/plugins'
import type { MxCommand, SkinId, ThemeChoice } from '../../shared/store'
import { ATTENTION_MUTE_MIN } from '../../shared/butler'
import { message } from './echo'
import { completingRead, readString } from './minibuffer'
import { findSkin, skinCatalog } from './skins'
import { isDarkTheme } from './ui-shared'

export interface MxCommandDeps {
  skinId: SkinId
  setSkin: (id: SkinId) => void
  theme: ThemeChoice
  setTheme: (t: ThemeChoice) => void
  wordWrap: boolean
  setWordWrap: (on: boolean) => void
  /** 眼前这条对话。`sessionId` 空 = 一句话都还没发过,历史里还没有它。 */
  chat: { tabId: string; sessionId: string | null; title: string | null; running: boolean } | null
  renameChat: (sessionId: string, title: string) => void
  /** 当前项目的插件面板,不适用的也在里面。null = 在「日常」,那里没有项目。 */
  panels: PluginPanelView[] | null
  openPanel: (view: PluginPanelView) => void
}

/** 单子上每一套风格包的名字;撞名的带上 id,不然挑中的可能是另一套。 */
function skinLabels(): Map<string, SkinId> {
  const all = skinCatalog()
  const dup = (name: string): boolean => all.filter((s) => s.name === name).length > 1
  return new Map(all.map((s) => [dup(s.name) ? `${s.name}(${s.id})` : s.name, s.id]))
}

function setSkin(id: SkinId, d: MxCommandDeps): void {
  d.setSkin(id)
  message(`风格包:${findSkin(id).name}`)
}

async function pickSkin(d: MxCommandDeps): Promise<void> {
  const labels = skinLabels()
  const now = findSkin(d.skinId)
  const picked = await completingRead({
    prompt: '换成哪套风格包',
    hint: `现在是「${now.name}」`,
    candidates: [...labels.keys()],
    requireMatch: true
  })
  const id = picked === null ? undefined : labels.get(picked)
  if (id) setSkin(id, d)
}

function stepSkin(step: 1 | -1, d: MxCommandDeps): void {
  const ids = skinCatalog().map((s) => s.id)
  if (ids.length < 2) return message('只装了这一套风格包')
  // 存着的那套可能已经卸了,屏幕上露着的是 findSkin 给的那套 —— 从看得见的那套往下数。
  const at = ids.indexOf(findSkin(d.skinId).id)
  setSkin(ids[(at + step + ids.length) % ids.length], d)
}

function toggleDark(d: MxCommandDeps): void {
  const skin = findSkin(d.skinId)
  if (skin.modes.length < 2) {
    return message(`「${skin.name}」只有${skin.modes[0] === 'dark' ? '深色' : '浅色'},换不了`)
  }
  // 按屏幕上此刻的样子取反,不按存着的那个值:「跟随系统」时存的是 auto。
  const next = isDarkTheme() ? 'light' : 'dark'
  d.setTheme(next)
  const name = next === 'dark' ? '深色' : '浅色'
  message(d.theme === 'auto' ? `${name}(不再跟随系统,要改回去在 设置 → 外观)` : name)
}

async function renameChat(d: MxCommandDeps): Promise<void> {
  const chat = d.chat
  if (!chat?.sessionId) return message('这条对话还没开始,发出第一句之后才能改名')
  const name = await readString({ prompt: '给这条对话起个名字', initial: chat.title ?? '' })
  if (name === null) return
  const title = name.trim().slice(0, 80)
  if (!title) return message('名字不能是空的 —— 没改')
  d.renameChat(chat.sessionId, title)
  message(`改成了「${title}」`)
}

function stopAnswer(d: MxCommandDeps): void {
  if (!d.chat?.running) return message('这条对话没有在写的回答')
  window.api.agent.interrupt(d.chat.tabId)
  message('让它停下了')
}

async function muteAttention(): Promise<void> {
  try {
    if (await window.api.butler.attentionMuted()) {
      await window.api.butler.unmuteAttention()
      message('「需要你关注」取消静音了')
    } else {
      await window.api.butler.muteAttention()
      message(`「需要你关注」静音 ${ATTENTION_MUTE_MIN} 分钟:不自动弹出,列表照记`)
    }
  } catch {
    message('没改成,静音还是原来那样')
  }
}

/** 单子上每个面板的名字和旁边那句话;撞名的带上插件名。 */
function panelLabels(views: PluginPanelView[]): Map<string, { view: PluginPanelView; note: string }> {
  const out = new Map<string, { view: PluginPanelView; note: string }>()
  for (const view of views) {
    const dup = views.filter((v) => v.title === view.title).length > 1
    const name = dup ? `${view.title}(${view.name} · ${view.panel})` : view.title
    const why =
      view.fit === 'checking' ? '正在判断适不适用' : view.fit === 'unknown' ? `没判断出适不适用${view.reason ? `:${view.reason}` : ''}` : ''
    out.set(name, { view, note: [view.name, why].filter(Boolean).join(' · ') })
  }
  return out
}

async function openPluginPanel(d: MxCommandDeps): Promise<void> {
  if (!d.panels) return message('「日常」里没有插件面板,先切到一个项目')
  const labels = panelLabels(d.panels.filter((v) => v.live && v.fit !== 'no'))
  if (!labels.size) {
    return message(d.panels.some((v) => v.live) ? '没有适用于这个项目的插件面板;要硬开,去 设置 → 插件管理 里那个插件的详情页' : '没有在用的插件带面板')
  }
  const picked = await completingRead({
    prompt: '打开哪个插件面板',
    candidates: [...labels.keys()],
    meta: (c) => labels.get(c)?.note ?? '',
    requireMatch: true,
    // 多半只有一个:弹出来直接回车就该打开高亮的那条。
    takeTop: true
  })
  const hit = picked === null ? undefined : labels.get(picked)
  if (hit) d.openPanel(hit.view)
}

export function runMxCommand(cmd: MxCommand, d: MxCommandDeps): void {
  switch (cmd) {
    case 'pick-skin':
      return void pickSkin(d)
    case 'next-skin':
      return stepSkin(1, d)
    case 'prev-skin':
      return stepSkin(-1, d)
    case 'toggle-dark':
      return toggleDark(d)
    case 'toggle-word-wrap':
      d.setWordWrap(!d.wordWrap)
      return message(`编辑器自动换行:${d.wordWrap ? '关' : '开'}`)
    case 'rename-chat':
      return void renameChat(d)
    case 'stop-answer':
      return stopAnswer(d)
    case 'mute-attention':
      return void muteAttention()
    case 'open-plugin-panel':
      return void openPluginPanel(d)
  }
}
