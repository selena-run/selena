// 一条待办里该打开哪个链接(⌃C ⌃O)。
//
// 会议的在它的「会议信息」里,和助理那颗「加入会议」同一个取法(shared/tasks.ts 的 meetingUrlOf)。
// 别的在备注里,取第一个。备注按 markdown 读、不拿正则扫:`[会议纪要](https://…(1))` 的收尾、导出时
// 补上的反斜杠、中文紧跟在网址后面,正则三样都会切错。

import type { Definition, Nodes, Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { MAX_EXTERNAL_URL } from '../../shared/api/system'
import { isCalendarTask } from '../../shared/butler'
import { remarkFixAutolinkTrail } from '../../shared/md-autolink-trail'
import { remarkCodeUrlLinks } from '../../shared/md-code-url'
import { meetingUrlOf, type OrgTask } from '../../shared/tasks'

// 反引号里整段是一个地址的也算,同对话正文(那也是一个点得开的链接)。
const reader = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkFixAutolinkTrail)
  .use(remarkCodeUrlLinks)
  .freeze()

const WEB = /^https?:\/\//i

/** 一段备注里头一个网址(从上往下)。邮件地址、相对路径、贴的图都不算。 */
export function firstLinkIn(md: string): string | null {
  if (!md.trim()) return null
  const tree = reader.runSync(reader.parse(md)) as Root
  const defs = new Map<string, string>()
  const walk = (n: Nodes, on: (n: Nodes) => string | null): string | null => {
    const hit = on(n)
    if (hit) return hit
    for (const c of 'children' in n ? n.children : []) {
      const deep = walk(c as Nodes, on)
      if (deep) return deep
    }
    return null
  }
  walk(tree, (n) => {
    if (n.type === 'definition') defs.set((n as Definition).identifier, n.url)
    return null
  })
  return walk(tree, (n) => {
    const url = n.type === 'link' ? n.url : n.type === 'linkReference' ? defs.get(n.identifier) : undefined
    // 编辑器导出时给网址里的 `_` 也补了反斜杠,裸写的网址上解析器不替我们拿掉。真的网址里没有反斜杠。
    return url && WEB.test(url) ? url.replace(/\\(?=[!-/:-@[-`{-~])/g, '') : null
  })
}

export interface TaskLink {
  url: string
  /** 从哪儿来的,给底栏那句话用。 */
  from: string
}

export function linkOfTask(t: OrgTask): TaskLink | null {
  const info = t.sourceInfo ? meetingUrlOf({ sourceInfo: t.sourceInfo }) : undefined
  if (info) return { url: info, from: isCalendarTask(t) ? '会议链接' : '源头带来的链接' }
  const note = firstLinkIn(t.notes ?? '')
  return note ? { url: note, from: '备注里的链接' } : null
}

/**
 * 打开它,返回为什么没打开(打开了是 null)。说话归调用方。
 *
 * ⚠️ **网址不许出现在任何一句话里**:底栏说过的都留在消息记录里,而会议链接、内网链接可能带着登录票据。
 * 主进程那头不认的(太长、拼不成地址)它不回话,这儿先按同一条界线看一眼,免得说了「打开了」其实没有。
 */
export function openTaskLink(t: OrgTask, say: (text: string) => void): string | null {
  const link = linkOfTask(t)
  if (!link) return '这一条里没有链接'
  if (link.url.length > MAX_EXTERNAL_URL || !URL.canParse(link.url)) return `${link.from}打不开:地址不完整,或者太长`
  window.api.browser.openExternal(link.url)
  say(`打开了${link.from}`)
  return null
}
