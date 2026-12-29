// **链接的那几条命令** —— Spacemacs 的 link-hint:⌥M x o / y 说光标处的,⌥M x O / Y / m / A 说眼前看得见的。
//
// 标签怎么贴、怎么选和 ⌘J 是同一层(avy-tags.tsx);候选从哪儿来见 links-on-screen.ts。照原版:只有一个就不
// 贴标签,直接办 —— 除非眼前还有够不着的,那个「唯一」多半不是要的那个。一次开好几个的(m / A)只管网址:
// 文件都开在同一格里,一起开只看得见最后那个。

import { useEffect, useState } from 'react'
import { TagLayer, useTagKeys, useTags } from './avy-tags'
import { message } from './echo'
import { killText, noteOtherCommand } from './kill-ring'
import { linkAtPoint, type Link } from './open-at-point'
import { linksOnScreen, type ScreenLinks } from './links-on-screen'

export type LinkCommand = 'link-open' | 'link-copy' | 'link-open-at-point' | 'link-copy-at-point' | 'link-open-many' | 'link-open-all'

const LINK_COMMANDS: ReadonlySet<string> = new Set<LinkCommand>([
  'link-open', 'link-copy', 'link-open-at-point', 'link-copy-at-point', 'link-open-many', 'link-open-all'
])
export const isLinkCommand = (cmd: string): cmd is LinkCommand => LINK_COMMANDS.has(cmd)

/** 正给哪些链接贴着标签、挑中之后干什么。 */
export interface LinkTagging extends ScreenLinks {
  mode: 'open' | 'copy' | 'many'
  /** 眼前有、可是够不着的那几块。没有是空串。 */
  beyond: string
  /** 每贴一次一个新的:标签还开着又叫了一遍,按过的字母不带过去。 */
  id: number
}

/** 键是在哪个别的文档里按的。它们里头的光标、链接、字,主窗口都够不着。 */
export type OtherPage = '网页' | '助理面板'
/** `layer` = 按键那一刻最里面那一层。 */
export const otherPage = (layer: string): OtherPage | null =>
  layer === 'preview' ? '网页' : layer === 'butler' ? '助理面板' : null

export interface LinkHost {
  tag: (t: LinkTagging) => void
  /** 动手前问一句。 */
  ask: (title: string, label: string, rows: readonly string[]) => Promise<boolean>
  from: OtherPage | null
}

let tagged = 0

/** 比这个多就先问一句:一下弹出十几个浏览器标签,收拾起来比多按一记回车麻烦。 */
const ASK_OVER = 5

function copy(link: Link): void {
  // 前后各断一次:连着 ⌃K 的两段会接成一条,这个地址哪边都不该接。
  noteOtherCommand()
  killText(link.address)
  noteOtherCommand()
  message(`已复制 ${link.address}`)
}

const act = (mode: 'open' | 'copy', link: Link): void => (mode === 'copy' ? copy(link) : link.open())

/** 眼前有、可是够不着的那几块。空串 = 都够得着。 */
function unreachable(foreign: boolean, from: OtherPage | null): string {
  const where = [(foreign || from === '网页') && '网页和 html / pdf 预览', from === '助理面板' && from].filter(Boolean)
  return where.length ? `${where.join('、')}里头的够不着` : ''
}

export function runLinkCommand(cmd: LinkCommand, h: LinkHost): void {
  if (cmd === 'link-open-at-point' || cmd === 'link-copy-at-point') {
    if (h.from) return message(`${h.from}里头的链接够不着,用鼠标点`)
    const link = linkAtPoint()
    if (!link) return message('光标处没有链接')
    if (cmd === 'link-open-at-point') return link.open()
    return link.address ? copy(link) : message('光标处这个按钮没有地址可复制')
  }
  const seen = linksOnScreen()
  const beyond = unreachable(seen.foreign, h.from)
  const web = cmd === 'link-open-many' || cmd === 'link-open-all'
  const links = seen.links.filter(({ link }) => (web ? link.kind === 'web' : cmd === 'link-open' || link.address))
  if (!links.length) {
    seen.close()
    const left = web && seen.links.length ? '眼前没有网址 —— 文件一次只开得了一个' : '眼前没有链接'
    return message(beyond ? `${left};${beyond},用鼠标点` : left)
  }
  if (cmd === 'link-open-all') {
    seen.close()
    return void openAll([...new Map(links.map(({ link }) => [link.address, link])).values()], h, beyond)
  }
  const mode = cmd === 'link-open-many' ? 'many' : cmd === 'link-copy' ? 'copy' : 'open'
  if (links.length === 1 && mode !== 'many' && !beyond) {
    seen.close()
    return act(mode, links[0].link)
  }
  h.tag({ ...seen, links, mode, beyond, id: ++tagged })
}

async function openAll(links: readonly Link[], h: LinkHost, beyond: string): Promise<void> {
  const n = links.length
  if (n > ASK_OVER && !(await h.ask(`打开这 ${n} 个网址`, '全部打开', links.map((l) => l.address)))) return
  for (const l of links) l.open()
  message(`打开了 ${n} 个网址${beyond && `;${beyond}`}`)
}

const DOES = { open: '打开', copy: '复制地址', many: '挑上,再按一次放下' } as const

export function LinkHints({ tagging, onClose }: { tagging: LinkTagging; onClose: () => void }): React.ReactElement {
  const { links, mode, beyond, close } = tagging
  const [picked, setPicked] = useState('')
  const [miss, setMiss] = useState(false)
  /** 挑上的那几个,按挑的先后(many)。 */
  const [chosen, setChosen] = useState<readonly number[]>([])
  const tags = useTags(links)
  useEffect(() => close, [close])

  // 先让浮层卸掉再打开:打开的动作会挪焦点、弹菜单。
  const finish = (): void => {
    onClose()
    if (!chosen.length) return message('一个都没挑')
    requestAnimationFrame(() => {
      for (const i of chosen) links[i].link.open()
      message(`打开了 ${chosen.length} 个网址`)
    })
  }

  useTagKeys(
    (key) => {
      if (key === 'Enter') return mode === 'many' ? finish() : undefined
      const to = tags.narrow(picked, key)
      setMiss(!to)
      setPicked(to && 'picked' in to ? to.picked : '')
      if (!to || !('at' in to)) return
      if (mode === 'many') return setChosen((was) => (was.includes(to.at) ? was.filter((i) => i !== to.at) : [...was, to.at]))
      onClose()
      requestAnimationFrame(() => act(mode, links[to.at].link))
    },
    onClose,
    ['Enter']
  )

  return (
    <div className="avy" role="presentation">
      <TagLayer tags={tags} picked={picked} on={new Set(chosen)} />
      <div className="avy__hint">
        {miss ? (
          <span className="avy__miss">没有这个标签 —— 重按一遍标签上的字母,或 Esc 退出</span>
        ) : (
          <span>
            {mode === 'many' ? '挑几个网址一起打开' : `${links.length} 个链接`},
            {picked ? (
              <>
                已按 <span className="kbd kbd--on">{picked}</span>,接着按标签上剩下的字母
              </>
            ) : (
              <>按标签上的字母{DOES[mode]}</>
            )}
            {mode === 'many' && (
              <>
                {' '}
                · 挑了 {chosen.length} 个,<span className="kbd">⏎</span> 全部打开
              </>
            )}
            {tags.hidden > 0 && <em className="avy__over">(还有 {tags.hidden} 个没编号,滚一下再来)</em>}
            {beyond && <em className="avy__over">({beyond})</em>}
          </span>
        )}
      </div>
    </div>
  )
}
