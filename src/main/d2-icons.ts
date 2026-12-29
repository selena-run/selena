// D2 的 `icon:` —— 主进程按白名单把图标取回来,内联成 data URI 再交给渲染层(2026-12-17)。
//
// ━━ 用户定的范围 ━━
// **只放行 D2 官方图标站的两个域名**:`icons.terrastruct.com`(文档里的例子全用它)和 `icons.d2lang.com`
// (站点首页的 canonical;2026-12-17 实测同路径内容逐字节相同、都不重定向)。别的地址一律不取,
// href 原样留着,渲染层的消毒(shared/diagram-sanitize.ts 的 d2AttrHook)把它连同 `<image>` 一起删。
// 理由同 remote-image.ts:渲染层 CSP 不放 https 图,远程图只能经主进程代取,开关就收在这一处。
// 起初只放 terrastruct(用户点名的那个),同日用户追加「官方域名都放行」。提示词仍只教 terrastruct 一个 ——
// 清单是按它逐个 curl 过的,两个域名混着写只会让同一个图标在缓存里存两份。
//
// ━━ 约束(都偏「宁可缺图标」)━━
//   · https、主机名精确等于白名单、不带端口 / 账号、路径以图片扩展名结尾 —— 最后一条也挡掉流式
//     输出里被截断的半截地址(`…docker.sv`),不为它白跑一趟网络;
//   · **不跟随重定向**(`redirect: 'error'`):白名单是对主机名的承诺,跳一下就到别处了;
//   · 单个 256 KB、每张图最多 60 个不同的图标、整张图最多等 6 秒(到点没回来的这次先空着);
//   · MIME 只认 D2_ICON_MIMES 那五种(和消毒那头同一张表)。
//
// ━━ 缓存 ━━
//   · 内存:同一地址并发只拉一趟;
//   · 磁盘:`<userData>/d2-icons/<sha256(url)>.json`。图标站内容不变(文件名带编号),所以不设过期;
//     整站 715 个图标,全拉一遍也就几 MB,不设上限;
//   · 404 / 403 / 410(S3 对不存在的 key 回 403)记 10 分钟的负缓存 —— 模型写错的地址,一张图
//     重渲几次不该每次都打一趟网络;断网 / 超时**不记**,下次接着试。
//
// 取字节复用 remote-image.ts 的 `fetchRemoteImageWith`(超时 / 边读边数 / 不带凭据),同样不走系统代理。

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fetchRemoteImageWith } from './remote-image'
import { D2_ICON_MIMES } from '../shared/diagram-sanitize'

export const D2_ICON_HOSTS: readonly string[] = ['icons.terrastruct.com', 'icons.d2lang.com']
export const D2_ICON_MAX_BYTES = 256 * 1024
export const D2_ICON_MAX_PER_DIAGRAM = 60
export const D2_ICON_WAIT_MS = 6_000
const NEG_TTL_MS = 10 * 60_000
const MEM_MAX = 400

type Fetch = (url: string, init: RequestInit) => Promise<Response>
type Icon = { mime: string; b64: string }
export type IconDeps = {
  fetchImpl: Fetch
  /** 磁盘缓存目录;null = 只用内存(拿不到 userData 时)。 */
  cacheDir: string | null
  waitMs?: number
  now?: () => number
}

export function isAllowedIconUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  return (
    u.protocol === 'https:' &&
    D2_ICON_HOSTS.includes(u.hostname) &&
    !u.port &&
    !u.username &&
    !u.password &&
    /\.(?:svg|png|jpe?g|gif|webp)$/i.test(u.pathname)
  )
}

const mem = new Map<string, Promise<Icon | null>>()
const neg = new Map<string, number>()

/** 测试用:清掉内存里的两份缓存。 */
export function resetD2IconCacheForTest(): void {
  mem.clear()
  neg.clear()
}

function diskPath(dir: string, url: string): string {
  return join(dir, createHash('sha256').update(url).digest('hex') + '.json')
}

async function readDisk(dir: string | null, url: string): Promise<Icon | null> {
  if (!dir) return null
  try {
    const j = JSON.parse(await readFile(diskPath(dir, url), 'utf8')) as Partial<Icon> & { url?: string }
    if (j.url !== url || typeof j.b64 !== 'string' || !(D2_ICON_MIMES as readonly string[]).includes(j.mime ?? '')) return null
    return { mime: j.mime!, b64: j.b64 }
  } catch {
    return null
  }
}

async function writeDisk(dir: string | null, url: string, icon: Icon): Promise<void> {
  if (!dir) return
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(diskPath(dir, url), JSON.stringify({ url, ...icon }))
  } catch {
    /* 写不进盘就只留内存那份 */
  }
}

async function load(url: string, deps: IconDeps): Promise<Icon | null> {
  const cached = await readDisk(deps.cacheDir, url)
  if (cached) return cached
  let status = 0
  const fetchNoRedirect: Fetch = async (u, init) => {
    const r = await deps.fetchImpl(u, { ...init, redirect: 'error' })
    status = r.status
    return r
  }
  const img = await fetchRemoteImageWith(fetchNoRedirect, url, D2_ICON_MAX_BYTES)
  if (!img || !(D2_ICON_MIMES as readonly string[]).includes(img.mime)) {
    if (status === 403 || status === 404 || status === 410) neg.set(url, (deps.now ?? Date.now)())
    return null
  }
  const icon = { mime: img.mime, b64: img.dataBase64 }
  void writeDisk(deps.cacheDir, url, icon)
  return icon
}

function getIcon(url: string, deps: IconDeps): Promise<Icon | null> {
  const t = neg.get(url)
  if (t !== undefined) {
    if ((deps.now ?? Date.now)() - t < NEG_TTL_MS) return Promise.resolve(null)
    neg.delete(url)
  }
  const hit = mem.get(url)
  if (hit) return hit
  const job = load(url, deps)
  // 失败的不留在内存(负缓存另记),成功的留着。
  void job.then((r) => {
    if (!r) mem.delete(url)
  })
  if (mem.size >= MEM_MAX) mem.delete(mem.keys().next().value as string)
  mem.set(url, job)
  return job
}

/** SVG 属性值里的实体还原成真字符(D2 把地址里的 `&` 写成 `&amp;`,AWS 图标名里就有)。 */
function unescapeAttr(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const IMAGE_HREF_RE = /(<image\b[^>]*?\s)((?:xlink:)?href)="([^"]*)"/g

/**
 * 把 SVG 里白名单内的 `<image href>` 换成 data URI。**永不抛**。
 * @returns svg:换好的;missing:本该取得到(地址合规)但这次没拿到的个数(断网 / 超时 / 站上没有)。
 */
export async function inlineD2Icons(svg: string, deps: IconDeps): Promise<{ svg: string; missing: number }> {
  const urls: string[] = []
  for (const m of svg.matchAll(IMAGE_HREF_RE)) {
    const u = unescapeAttr(m[3])
    if (isAllowedIconUrl(u) && !urls.includes(u) && urls.length < D2_ICON_MAX_PER_DIAGRAM) urls.push(u)
  }
  if (!urls.length) return { svg, missing: 0 }
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<null>((res) => {
    timer = setTimeout(() => res(null), deps.waitMs ?? D2_ICON_WAIT_MS)
  })
  const got = new Map<string, string>()
  let missing = 0
  try {
    const icons = await Promise.all(urls.map((u) => Promise.race([getIcon(u, deps).catch(() => null), deadline])))
    urls.forEach((u, i) => {
      const icon = icons[i]
      if (icon) got.set(u, `data:${icon.mime};base64,${icon.b64}`)
      else missing++
    })
  } finally {
    clearTimeout(timer)
  }
  const out = svg.replace(IMAGE_HREF_RE, (all, pre: string, attr: string, v: string) => {
    const data = got.get(unescapeAttr(v))
    return data ? `${pre}${attr}="${data}"` : all
  })
  return { svg: out, missing }
}
