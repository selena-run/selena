// md 预览里那些**相对路径的图**(`![图 2](img/02-rope-reading.svg)`)—— 按这份 md 所在的目录
// 读出来,原地换成 `data:` URL。接线在 ui-shared.tsx 的 MarkdownView(`readImage` 那个 prop)。
//
// 为什么需要它:和 md-links.ts 文件头讲的是**同一个**缺口,只是那边修的是 `<a>`、这边是 `<img>`。
// 正文是 `dangerouslySetInnerHTML` 直出的,浏览器拿**页面自己的 base URL** 解析相对 src:
//   · 打包版解析成 `file:///…/out/renderer/img/x.svg`,dev 版解析成 vite 端口下的同名路径 ——
//     两边都是 404,图是裂的(2026-11-12 用户报「md 渲染不支持 svg 吗」,其实 png 也一样);
//   · 远程项目的文件压根不在这台机器上,按路径找更不可能找到。
// 走 `fs.readImage`(编辑器打开图片用的同一条 IPC):本机 / 远程引擎都通,svg 也收,CSP 的
// `img-src` 本来就放行 `data:`,所以不用动 CSP。
//
// ⚠️ 两条约束,破了都是**静默**的(整段推理见 ui-shared.tsx 里 MarkdownView 的注释):
//   ① **只改 `<img>` 自己的属性,不往正文里插任何节点。** 就地编辑靠 md-blocks.ts 的
//      `alignBlocks` 按「顶层子元素个数 + 标签」把 DOM 对回源文本,多一个"加载中/读不到"的
//      兄弟节点,整篇的双击编辑就全部失效,且不报错。读不到就让它保持裂图,原因写在 title 上。
//   ② **改在挂上 DOM 之后,不拼进 HTML 字符串。** 拼进字符串 ⇒ 图到货时 html 变了 ⇒ React
//      重写 innerHTML ⇒ 读者的选区被折叠、开着的编辑框底下的正文整片换掉。
//
// 远程图(`https://…`,2026-12-17):CSP 不放行,同样换成 data URL —— 字节由主进程代取
// (main/remote-image.ts 头注讲了为什么不放开 CSP)。只有传了 `remote` 才处理,而只有 md 文件预览传
// (MarkdownView 里 `readImage` 在才给),所以聊天 / 秘书 / 方案 tab 里的远程图照旧不显示。
//
// 编辑不受影响:块编辑框里的文字切自**源文本**(`textRef` + `blockText`),从来不读 DOM,所以
// 双击图片那一段看到的仍然是 `![…](img/x.svg)`。

import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { FsImage } from '../../shared/fs'
import { resolveDocLink } from './md-links'

/** 按**项目相对路径**(或项目外文件的绝对路径)读一张图。调用方负责把项目 id 绑好。 */
export type MdImageReader = (path: string) => Promise<FsImage | null>

/** 拉一张 http/https 的远程图(主进程代取)。 */
export type MdRemoteImageReader = (url: string) => Promise<FsImage | null>

const REMOTE_RE = /^https?:\/\//i

/** 原始 src 记在这儿:换成 data URL 之后 `getAttribute('src')` 就看不出它本来指向哪了。 */
const ORIG_ATTR = 'data-md-src'

type Cache = {
  /** 读这批图用的是谁 + 哪个目录 —— 任一变了(换项目 / 换文件)整份作废。 */
  read: MdImageReader
  remote: MdRemoteImageReader | undefined
  baseDir: string
  /** 已到手的:路径 → data URL(null = 读不到)。命中的话在 layout effect 里同步换上,不闪。 */
  done: Map<string, string | null>
  /** 在路上的。innerHTML 被重写过一次(编辑提交、切主题)时,新的 `<img>` 接着等同一趟。 */
  pending: Map<string, Promise<string | null>>
}

/**
 * 每次正文 innerHTML 被(重新)写进去之后,把里面的相对路径图换成读出来的 data URL。
 *
 * @param inner MarkdownView 喂给 `dangerouslySetInnerHTML` 的那个对象 —— **它换引用 ⇔ innerHTML
 *   被重写**(两者是同一个 useMemo),所以拿它当依赖正好覆盖"所有让 src 变回相对路径"的时机,
 *   不多也不少。
 * @param baseDir 这份 md 所在的目录;undefined = 这块正文不是文件(方案 tab、秘书),不处理。
 * @param read 不传 = 不处理(只读的分栏预览以外,没有项目上下文的面板就别瞎读)。
 *
 * ⚠️ 缓存跟着这个组件实例走,换项目 / 换文件就清。代价:图在磁盘上被改了、md 没动,预览里
 *    还是旧图,重新打开这份 md 才刷新。没订 `fs.onChanged`:那条是项目级广播,任何文件一动
 *    就得把整篇的图重读一遍,换来的只是"改图时预览跟手",不划算。
 */
export function useMdImages(
  hostRef: RefObject<HTMLElement | null>,
  inner: object,
  baseDir: string | undefined,
  read: MdImageReader | undefined,
  remote?: MdRemoteImageReader
): void {
  const cacheRef = useRef<Cache | null>(null)
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || baseDir === undefined || !read) return
    let cache = cacheRef.current
    if (!cache || cache.read !== read || cache.remote !== remote || cache.baseDir !== baseDir) {
      cache = { read, remote, baseDir, done: new Map(), pending: new Map() }
      cacheRef.current = cache
    }
    const c = cache
    let live = true
    const apply = (img: HTMLImageElement, raw: string, rel: string, url: string | null): void => {
      // ⚠️ 成功这支**不碰 title**:`![alt](x.svg "说明")` 的 title 是作者写的。
      if (url) {
        img.src = url
        return
      }
      // 读不到:还回原样的 src,让浏览器画它那个标准的裂图(配 alt)—— 读者一眼看得出"这儿
      // 本该有张图"。光秃秃显示 alt 文字的话,会被当成正文里就写着这么一句。
      img.setAttribute('src', raw)
      img.title = REMOTE_RE.test(rel) ? `拉不到远程图片:${rel}` : `读不到图片:${rel}`
    }
    for (const img of host.querySelectorAll<HTMLImageElement>('img')) {
      // 已经换过的(同一份 DOM 上 effect 又跑了一次)以记下的原值为准。
      const raw = img.getAttribute(ORIG_ATTR) ?? img.getAttribute('src') ?? ''
      // 和链接同一套解析:带 scheme(`https:`/`data:`/`selena-img:`)、`/` 开头、`#`、`../` 走出根
      // 的一律 null,原样不动。
      // 远程图的键就是 URL 本身 —— 和相对路径撞不上(resolveDocLink 对带 scheme 的一律给 null)。
      const remoteUrl = c.remote && REMOTE_RE.test(raw) ? raw : null
      const rel = remoteUrl ?? resolveDocLink(baseDir, raw)
      if (rel === null) continue
      img.setAttribute(ORIG_ATTR, raw)
      if (c.done.has(rel)) {
        apply(img, raw, rel, c.done.get(rel) ?? null)
        continue
      }
      // 等的这段时间先摘掉 src:不然浏览器先画一个裂图,到货再"啪"地换掉 —— 读得到的图
      // 也会闪一下"坏了"。
      img.removeAttribute('src')
      let job = c.pending.get(rel)
      if (!job) {
        job = (remoteUrl && c.remote ? c.remote(remoteUrl) : c.read(rel))
          .then((got) => (got ? `data:${got.mime};base64,${got.dataBase64}` : null))
          .catch(() => null)
          .then((url) => {
            c.done.set(rel, url)
            c.pending.delete(rel)
            return url
          })
        c.pending.set(rel, job)
      }
      void job.then((url) => {
        // innerHTML 被重写过 ⇒ 这个 `<img>` 已经不在了,新的那个由下一轮 effect 接手。
        if (!live || !img.isConnected || img.getAttribute(ORIG_ATTR) !== raw) return
        apply(img, raw, rel, url)
      })
    }
    return () => {
      live = false
    }
  }, [hostRef, inner, baseDir, read, remote])
}
