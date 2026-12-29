// 聊天代码块的语法高亮(react-markdown 那条路;md 预览走的是 code-highlight.ts 的 highlightCodeIn)。
//
// 两条路用同一个分词器 + 同一份 `tokenStyle`,所以同一段代码在聊天里和在 md 预览里颜色一致。
//
// ⚠️ 这个文件本身很轻,shiki 由 `import('./code-highlight')` 按需拉:聊天里第一次出现带语言的
//    代码块之前,不付 shiki 的钱。拉到之后存进模块变量,后面每块都是**同步**着色 ——
//    虚拟列表里行反复挂载/卸载,每次挂载先闪一帧素色再变彩色是看得见的闪烁。
import { Children, isValidElement, useEffect, useMemo, useState, type ReactNode } from 'react'
import type * as HL from './code-highlight'

type Mod = typeof HL
let mod: Mod | null = null
let modP: Promise<Mod> | null = null
function loadMod(): Promise<Mod> {
  modP ??= import('./code-highlight').then((m) => (mod = m))
  return modP
}

/**
 * 流式生成中,超过这么多字的代码块先不着色,封口后再一次性上色。
 * 每来一个 token 整块重分一次词,块越大越是 O(n²):几 KB 以内一趟一两毫秒,无所谓;
 * 几十 KB 的块每个 token 重分几十毫秒,流式那一屏会被拖慢。
 */
const STREAM_MAX = 8_000

/** pre 的 children 是不是**一个**带语言、内容全是文本的 `<code>`;是就拆出来。 */
export function fencedCodeOf(children: ReactNode): { cls: string; lang: string; text: string } | null {
  const arr = Children.toArray(children)
  if (arr.length !== 1 || !isValidElement(arr[0])) return null
  const p = arr[0].props as { className?: string; children?: ReactNode }
  const cls = p.className ?? ''
  const m = cls.match(/(?:^|\s)language-(\S+)/)
  if (!m) return null
  const inner = Children.toArray(p.children)
  // 里面混进了元素(不该发生 —— rehypeFileMentions 不进代码块)就别碰,原样渲染
  if (!inner.every((c) => typeof c === 'string')) return null
  return { cls, lang: m[1], text: inner.join('') }
}

/**
 * 着好色的 `<code>`;着不了(语言不认识 / 太大 / 还在流式且超长 / 语法还没到)就返回 `fallback`。
 * 语法没到时这一帧给素色,拉到之后自己重渲一次。
 */
export function HighlightedCode({
  code,
  streaming,
  fallback
}: {
  code: { cls: string; lang: string; text: string }
  streaming: boolean
  fallback: ReactNode
}): ReactNode {
  const [tick, setTick] = useState(0)
  const m = mod
  const id = m ? m.resolveLang(code.lang) : undefined // undefined = 模块还没到,还不知道
  const skip = id === null || (streaming && code.text.length > STREAM_MAX)
  const ready = !!m && !!id && m.isLangReady(id)
  useEffect(() => {
    if (skip || ready) return
    let live = true
    void loadMod()
      .then((mm) => {
        const lid = mm.resolveLang(code.lang)
        return lid ? mm.ensureLang(lid) : false
      })
      .then((ok) => {
        if (ok && live) setTick((n) => n + 1)
      })
    return () => {
      live = false
    }
  }, [skip, ready, code.lang])
  const lines = useMemo(
    () => (!skip && ready && m && id ? m.tokenize(code.text, id) : null),
    // tick 进依赖:语法到货那一下要重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [skip, ready, id, code.text, tick]
  )
  if (!lines || !m) return fallback
  const out: ReactNode[] = []
  lines.forEach((line, i) => {
    if (i > 0) out.push('\n')
    line.forEach((t, j) => {
      const st = m.tokenStyle(t)
      out.push(
        st.color || st.fontStyle || st.fontWeight || st.textDecoration ? (
          <span key={`${i}.${j}`} style={st}>
            {t.text}
          </span>
        ) : (
          t.text
        )
      )
    })
  })
  if (code.text.endsWith('\n')) out.push('\n')
  return (
    <code className={code.cls} data-hl="">
      {out}
    </code>
  )
}
