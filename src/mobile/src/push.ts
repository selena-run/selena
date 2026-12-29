// 手机上「开启通知」这件事的全部状态机。
//
// 为什么值得单独一个文件:这条路上有**五道**各自会失败的闸,而它们该说的话完全不一样 ——
// 混在一个 if 里的结果是屏幕上永远只有一句"开不了",而人不知道该去点哪儿。
//
//   ① 这个浏览器有没有 SW / PushManager        → 一句"这台设备上开不了"
//   ② iOS:**必须先装到主屏**                   → "先装到主屏,再回来开"(在 Safari 标签页里
//                                                 `requestPermission` 根本不会给你 granted)
//   ③ 系统权限                                  → 没问过 = 可以问;被拒 = 只能去系统设置里改
//   ④ 电脑那边有没有 VAPID 公钥                 → "这台电脑上开不了"(safeStorage 不可用)
//   ⑤ subscribe / 上交这一趟网络                → 一句真实的错误
//
// ⚠️ ②③ 那两句最容易被写成同一句,而它们让人做的事**相反**:一个要他去"添加到主屏幕",
//    另一个要他去 设置 → 通知。写成一句"通知没开"就等于什么都没说。
//
// ⚠️ `Notification.requestPermission()` **必须在用户手势里同步调起**(点击事件的调用栈里)。
//    在 `await` 之后调是这条路最隐蔽的坑:iOS 会当场拒掉,而且**不报错、直接返回 default**,
//    看起来就像"他点了取消"。所以 `enable()` 里那一步刻意排在所有 await **之前**。

import type { Conn } from './net'
import { coercePushSubscription } from '@shared/remote'

/**
 * SW 的脚本和作用域。
 *
 * 两个都是**相对**的,这是刻意的:vite 的 `base: './'` 让同一份产物挂在 `/` 还是 `/m/` 都能跑
 * (见 vite.mobile.config.ts),而 SW 的 scope 默认就是脚本所在目录 —— 于是挂在哪儿,
 * scope 就跟到哪儿,不用为部署路径改代码。
 *
 * ⚠️ `getRegistration()` 的参数是 **client URL(哪个页面)**,不是脚本 URL —— 传 `./sw.js`
 *    虽然碰巧也能工作(那个路径确实落在 scope 里),但读起来像是在按脚本查,下一个人照着
 *    抄到别处就错了。查的是"谁控制这一层",所以传 `./`。
 */
const SW_URL = './sw.js'
const SW_SCOPE = './'

export type PushState =
  /** 这台设备/这个浏览器压根没有推送(旧 iOS、或某些第三方浏览器)。 */
  | 'unsupported'
  /** iOS 专有的一档:得先「添加到主屏幕」。 */
  | 'need-standalone'
  /** 可以问权限了(还没问过)。 */
  | 'can-ask'
  /** 系统里被拒了 —— 只能去 设置 里改,网页问不动了。 */
  | 'denied'
  /** 权限有了,但这台电脑还没收到订阅(装完 app 换了电脑、或上一次上交失败)。 */
  | 'granted-not-subscribed'
  /** 开着。 */
  | 'on'

/**
 * 装到主屏了吗。
 *
 * 判据用 `navigator.standalone` **优先**,不是 `display-mode` —— 2026-08-10 真机实测
 * (iOS 18.7 / Safari 26.6):从主屏图标启动时 `navigator.standalone === true`,而
 * `matchMedia('(display-mode: standalone)')` 是 **false**。两个都留着:安卓那边没有
 * `navigator.standalone`,靠 display-mode。
 */
export function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches
}

/** iOS 吗 —— 只用来决定"要不要说那句『先装到主屏』"。 */
function isIOS(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
}

export function supported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

/**
 * 现在是哪一档。**只读,不会弹任何东西** —— 画界面时可以随便调。
 *
 * ⚠️ 它会 `getRegistration()`(一次异步查询),但**不注册** —— 注册是 `enable()` 的事。
 *    在渲染路径上注册 SW 等于"打开秘书屏就悄悄装了个 SW",那不该在没人点过按钮时发生。
 */
export async function state(): Promise<PushState> {
  if (!supported()) return 'unsupported'
  // iOS 上不装到主屏就问不出权限(见文件头②)。这一档要**在问权限之前**判,不然人会点了
  // 按钮、什么都没发生,然后再也不知道该做什么。
  if (isIOS() && !isStandalone()) return 'need-standalone'
  if (Notification.permission === 'denied') return 'denied'
  if (Notification.permission !== 'granted') return 'can-ask'
  const reg = await navigator.serviceWorker.getRegistration(SW_SCOPE)
  const sub = await reg?.pushManager.getSubscription()
  return sub ? 'on' : 'granted-not-subscribed'
}

/**
 * 开。**必须从一次真实的点击里调**(见文件头那条 ⚠️)。
 *
 * 回一句给人看的话:`null` = 成了,字符串 = 没成的原因。刻意不抛 —— 这条路上每一种失败都
 * 有一句该说给人听的话,而 `catch (e) { e.message }` 会把它们全压成一句技术性的错误。
 */
export async function enable(conn: Conn): Promise<string | null> {
  if (!supported()) return '这台设备上开不了通知。'
  if (isIOS() && !isStandalone()) return '先把 Selena「添加到主屏幕」,从那个图标进来才能开通知 —— iOS 的规矩。'

  // ⚠️ **权限第一步,而且在任何 await 之前。** 顺序反了 iOS 会静默给 default(见文件头)。
  if (Notification.permission !== 'granted') {
    const got = await Notification.requestPermission()
    if (got === 'denied') return '你刚拒了。要开就去 设置 → 通知 → Selena 里打开。'
    if (got !== 'granted') return '没开成 —— 再点一次试试。'
  }

  // 电脑那边的 VAPID 公钥。**先问它再注册 SW**:问不到就说明这台电脑上开不了,
  // 那时不该已经在手机上装了个 SW 下来。
  let publicKey: string
  try {
    const r = (await conn.ask('push.key')) as { publicKey?: unknown } | null
    if (!r || typeof r.publicKey !== 'string') return '这台电脑上开不了推送(它的加密存储不可用)。'
    publicKey = r.publicKey
  } catch (e) {
    return `问不到电脑那边的推送公钥:${(e as Error).message}`
  }

  try {
    const reg = await navigator.serviceWorker.register(SW_URL)
    // `ready` 等它真的激活 —— 刚 register 完就 subscribe 在部分实现上会拿到一个还没
    // 激活的 registration。
    await navigator.serviceWorker.ready
    // 已经订过就复用那一份(重复 subscribe 会拿到同一个,但 iOS 上换过系统 token 时不一定)。
    const sub =
      (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({
        // iOS 只接受 true —— 给 false 会直接抛。它的含义是"每条 push 都会弹通知",
        // 而那个承诺由 sw.js 那边兑现(那个文件头上写着为什么必须兑现)。
        userVisibleOnly: true,
        applicationServerKey: b64urlToBytes(publicKey)
      }))
    // 交给电脑。**`toJSON()` 而不是手搓** —— 那两个 key 在对象上是 ArrayBuffer,
    // 只有 `toJSON()` 会把它们转成 base64url(而服务端那道校验正是按 base64url 写的)。
    //
    // ⚠️ 在这儿先夹一道**和服务端同一个函数**。原来是直接把 `json.endpoint` 这些
    //    `string | undefined` 塞进去:缺字段时 `JSON.stringify` 把键整个丢掉,服务端收到
    //    一份残缺的订阅、回一句"这份推送订阅认不出来,重新开一次通知试试" —— 而重开一次
    //    会得到**一模一样**的结果。闸挪到这头之后,说的是真话,而且不用跑一趟网络。
    const sub2 = coercePushSubscription(sub.toJSON())
    if (!sub2) return '浏览器给出的推送订阅不完整(缺 endpoint 或密钥)—— 这台设备上开不了。'
    await conn.ask('push.subscribe', sub2)
    return null
  } catch (e) {
    return `开通知没成:${(e as Error).message}`
  }
}

/**
 * 关。
 *
 * **两头都要做**:手机这边 `unsubscribe()`,电脑那边删掉那条记录。只做一半的话 ——
 * 只删电脑那条,手机还占着一个订阅;只在手机 unsubscribe,电脑之后每次推送都往一个死端点
 * 发一遍(苹果回 410,而那是事后才知道的)。
 *
 * 电脑那条**先删**:万一后半段断网了,留下的状态是"电脑不会再推"(安全的那一侧),
 * 而不是"电脑还在推、手机已经收不到"。
 */
export async function disable(conn: Conn): Promise<string | null> {
  try {
    await conn.ask('push.unsubscribe')
  } catch (e) {
    return `没关成(电脑那边没应):${(e as Error).message}`
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration(SW_SCOPE)
    await (await reg?.pushManager.getSubscription())?.unsubscribe()
  } catch {
    // 手机这半边没退干净不影响结果:电脑已经不会再推了,而这个订阅没人用。
  }
  return null
}

/**
 * base64url → 字节。`applicationServerKey` 只收 BufferSource,**给字符串会抛**
 * (报的是一句和 base64 无关的 `InvalidCharacterError`,很难往这儿想)。
 */
function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const raw = atob(b64)
  // ⚠️ 显式先造 `ArrayBuffer` 再包 —— `new Uint8Array(len)` 的类型是
  //    `Uint8Array<ArrayBufferLike>`(可能是 SharedArrayBuffer),而 `applicationServerKey`
  //    要的是 `ArrayBufferView<ArrayBuffer>`,新版 TS 会拒。运行时完全等价。
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** 这一档该在界面上说什么 —— 文案和状态放一处,免得两边漂。 */
export function label(s: PushState): { text: string; action: 'enable' | 'disable' | null; hint?: string } {
  switch (s) {
    case 'unsupported':
      return { text: '这台设备上开不了通知', action: null }
    case 'need-standalone':
      return { text: '通知没开', action: null, hint: '把 Selena 添加到主屏幕,从那个图标进来才能开 —— iOS 的规矩。' }
    case 'can-ask':
      return { text: '通知没开', action: 'enable', hint: '开了之后,她卡在一张卡上等你时会推给你。' }
    case 'denied':
      return { text: '通知被系统挡了', action: null, hint: '去 设置 → 通知 → Selena 里打开,再回来。' }
    case 'granted-not-subscribed':
      // 权限有、订阅没上去 —— 常见于换了电脑(订阅是挂在那台电脑上的)。这一档**能修**,
      // 所以给的是 enable 而不是一句解释。
      return { text: '通知还没连上这台电脑', action: 'enable' }
    case 'on':
      return { text: '通知开着', action: 'disable' }
  }
}
