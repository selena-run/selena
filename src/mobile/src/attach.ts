// 往对话里放一张图 —— 选、压、传,然后拿一枚 content-id。
//
// **为什么手机端一定要先压一遍**:这不是"顺手优化"。iPhone 相册里那张照片是 HEIC、
// 4032×3024、三四 MB —— 而 Claude 的 image 块**不收 HEIC**(服务端白名单里也没有,
// 直传就是一句 415「这个格式发不了」)。过一遍 canvas 同时办成两件事:格式归一到 JPEG、
// 尺寸收到长边 {@link MAX_EDGE}。所以压缩这一步是**必需的**,删掉它这条路就是坏的。
//
// **为什么先传后发,而不是把 base64 塞进 `chat.send`**:那是 WS 上的一帧,一张 300KB 的图
// base64 之后 400KB —— 超过 `MAX_WS_FRAME` 会**掐断整条连接**(不是丢一帧;img.ts 头上
// 为下行那半边解释过同一件事)。所以字节走 `POST /img`,WS 上跑的还是小 JSON。
// 白拿的两个好处:内容寻址 ⇒ 同一张图重发不再传第二遍;上传和发送分开 ⇒ 你可以先选图、
// 慢慢打字,按发送那一下是即时的。

import { loadAuth } from './net'

/**
 * 长边上限。1568 是 Claude 视觉那边"再大也不会更清楚"的那个数(超过它服务端自己会缩),
 * 传更大的像素只是让手机在隧道里多等几秒。
 */
export const MAX_EDGE = 1568
/** JPEG 质量。0.82 是截图上文字仍然锐利、体积又能掉到十分之一的那一档。 */
const QUALITY = 0.82
/** 一句话最多带几张(和电脑端 composer、以及服务端 `MAX_REMOTE_IMAGES` 同一个数)。 */
export const MAX_ATTACH = 8

/**
 * 缩放之后的宽高。**纯函数,单测钉的是它** —— canvas 那一段在 jsdom 里跑不起来,
 * 而"长边多大、比例有没有变"恰恰是这里唯一会算错的东西。
 *
 * 比上限小的**不放大**:一张 200px 的图拉到 1568 只会变糊、还更大。
 */
export function fitSize(w: number, h: number, max = MAX_EDGE): { w: number; h: number } {
  const long = Math.max(w, h)
  if (!Number.isFinite(long) || long <= 0) return { w: 0, h: 0 }
  if (long <= max) return { w: Math.round(w), h: Math.round(h) }
  const k = max / long
  // 向上取整到 1:极端长条(比如 4000×3)缩完那一边会是 0,而 0 宽的 canvas 画不出东西。
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) }
}

/**
 * 一次粘贴里有没有图 —— 有就把那几张给出来,**并且意味着这一下不该再走默认的文本粘贴**。
 *
 * ⚠️ **剪贴板里有文字时一律让路(返回空)**,这是这个函数唯一需要想清楚的地方:
 * 从网页上复制一段带图的富文本,剪贴板里同时有 `text/plain` 和 `image/png` —— 那种时候
 * 人想粘的是**字**。判成"发图"就会当场吃掉一整段文字,而输入框里什么都没出现。
 * 反过来漏判一张图只是"没加上",再点一下「＋」就补上了 —— 两种错的代价差着一个量级。
 *
 * 截图那条主路不受影响:iOS 截屏、macOS 截图、右键「拷贝图像」,剪贴板里都**只有图**。
 *
 * 纯函数(只读入参),单测钉的是它 —— 真发一次带图的 `paste` 在 jsdom 里造不出来。
 */
export function pastedImages(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return []
  // ⚠️ 判据是**真读一次** `text/plain`,不是看 `types` 里有没有它:Safari 会挂一个空的
  //    text/plain 上来,只看类型清单的话截图粘贴会被这条误伤成"有文字",一张都加不进来。
  if ((dt.getData?.('text/plain') ?? '').trim()) return []
  const out: File[] = []
  for (const it of Array.from(dt.items ?? [])) {
    if (it.kind !== 'file' || !it.type.startsWith('image/')) continue
    const f = it.getAsFile()
    if (f) out.push(f)
  }
  return out
}

/**
 * 待发的一张图。`url` 是本地 object URL(缩略图)。
 *
 * ⚠️ **写成判别联合而不是"state + 可选的 id"是刻意的**:`ready` 那一支里 `id` 是必填的,
 * 于是"状态说传完了、却没有 id"在类型上就不成立。第一版是 `state` 和 `id` 各判一次 ——
 * 变异验证当场证明那两处里有一处是白写的(把 `state` 那半边删掉,测试全绿)。
 * 同一条规矩只该有一处真值(net.ts 头上为重连那件事写过同一句)。
 */
export type Attached =
  | { key: string; url: string; state: 'uploading' }
  | { key: string; url: string; state: 'ready'; id: string }
  | { key: string; url: string; state: 'failed'; error: string }

/** 一张图 → 压好的 JPEG。解不出来(坏文件、Safari 不认的格式)就抛。 */
async function shrink(file: Blob): Promise<Blob> {
  const src = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = src
    // `decode()` 而不是 onload:onload 之后 Safari 有时还没解码完,那一帧画到 canvas 上是空的。
    await img.decode()
    const { w, h } = fitSize(img.naturalWidth, img.naturalHeight)
    if (w === 0 || h === 0) throw new Error('这张图读不出尺寸')
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('画不出来')
    ctx.drawImage(img, 0, 0, w, h)
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/jpeg', QUALITY))
    if (!blob) throw new Error('压不出来')
    return blob
  } finally {
    // 原图那份 URL 到这儿就没用了(缩略图用的是压完那份)—— 不放会一直占着内存。
    URL.revokeObjectURL(src)
  }
}

/** 传一张图,拿回 content-id。 */
async function upload(blob: Blob): Promise<string> {
  const auth = loadAuth()
  if (!auth) throw new Error('还没配对')
  const r = await fetch('./img', {
    method: 'POST',
    headers: { authorization: `Bearer ${auth.token}`, 'content-type': blob.type || 'image/jpeg' },
    body: blob
  })
  if (!r.ok) {
    // 服务端那两句话是**给人看的**(「这张图太大了」/「这个格式的图发不了」),原样往上带;
    // 带不出来才退回状态码 —— 一个数字总比一片沉默强。
    const said = (await r.json().catch(() => null)) as { error?: string } | null
    throw new Error(said?.error ?? `传不上去(${r.status})`)
  }
  const body = (await r.json().catch(() => null)) as { id?: string } | null
  if (!body?.id) throw new Error('电脑那头没给回图片编号')
  return body.id
}

/**
 * 输入框上方那条待发图。
 *
 * ⚠️ **它是有状态的,而且必须活过重画** —— 主对话每来一个 token 就重画一次,而这条待发条
 * 挂在输入排上(输入排是常驻的,见 main.ts 的 wireVoice)。状态记在这个对象里、DOM 只是
 * 它的投影,所以重画多少次都不会把你选好的图弄丢。
 */
export class Attachments {
  private items: Attached[] = []
  private n = 0

  constructor(private readonly onChange: () => void) {}

  list(): readonly Attached[] {
    return this.items
  }

  /** 能发出去的那几张。上传还没回来的、失败的都不算 —— 发送时按它取。 */
  ids(): string[] {
    return this.items.filter((a) => a.state === 'ready').map((a) => a.id)
  }

  /** 还有没有在传的(发送键要等它)。 */
  busy(): boolean {
    return this.items.some((a) => a.state === 'uploading')
  }

  /**
   * 这一项还在不在列表里(中途被删掉就别再往它身上写状态)—— 在的话就换成新的那一版。
   *
   * ⚠️ **按 `key` 找,不按对象同一性**:每换一次状态就是一个新对象(判别联合改不了原地),
   * 而"这一张还在不在"问的是位置,不是引用。回来时人早就删掉它了 —— 那时候写进去等于
   * 让一张刚被删掉的图**复活**,然后跟着下一句一起发出去。
   */
  private replace(key: string, next: Attached): void {
    const i = this.items.findIndex((a) => a.key === key)
    // 找不到 = 中途被删掉了。**什么都不做** —— 那份 object URL 已经在列表里躺过一轮,
    // `remove()` 出手时就还回去了(唯一的例外在 add 里,那儿它还没来得及入列)。
    if (i < 0) return
    this.items[i] = next
    this.onChange()
  }

  /** 选好的文件进来:每一张各自压、各自传 —— 一张失败不牵连别的。 */
  add(files: readonly File[]): void {
    for (const f of files) {
      if (this.items.length >= MAX_ATTACH) break
      const key = `a${++this.n}`
      // 先占位再压:大图压一下要几百毫秒,这期间屏幕上得有东西,不然读作"点了没反应"。
      this.items.push({ key, url: '', state: 'uploading' })
      void (async () => {
        let url = ''
        try {
          const blob = await shrink(f)
          url = URL.createObjectURL(blob)
          // ⚠️ 压这一下有几百毫秒,人完全来得及在这期间把它删掉 —— 而这份 URL **还没进过
          //    列表**,`remove()` 那条路碰不到它。这是唯一要在这儿自己还的地方。
          if (!this.items.some((a) => a.key === key)) {
            URL.revokeObjectURL(url)
            return
          }
          this.replace(key, { key, url, state: 'uploading' })
          this.replace(key, { key, url, state: 'ready', id: await upload(blob) })
        } catch (e) {
          this.replace(key, { key, url, state: 'failed', error: (e as Error).message })
        }
      })()
      this.onChange()
    }
  }

  remove(key: string): void {
    const i = this.items.findIndex((a) => a.key === key)
    if (i < 0) return
    const [gone] = this.items.splice(i, 1)
    if (gone?.url) URL.revokeObjectURL(gone.url)
    this.onChange()
  }

  /** 发出去之后清空。**object URL 要一张张还回去** —— 不 revoke 就是内存泄漏。 */
  clear(): void {
    for (const a of this.items) if (a.url) URL.revokeObjectURL(a.url)
    this.items = []
    this.onChange()
  }
}
