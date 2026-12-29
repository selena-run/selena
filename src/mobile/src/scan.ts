// 用手机摄像头扫电脑上那张配对二维码。
//
// 为什么手机里也要有一个扫码器 —— iOS 的相机 App 本来就能扫那张码(码里是完整 URL,扫到
// 会弹一个可点的横幅)。但那条路只在**第一次**好用:之后这个页面已经装在主屏上了,而配对码
// 三分钟就过期,再配一次(换手机、被吊销、令牌清了)时,从主屏图标进来的人只剩"手输 20 个
// 字符"这一条路。那 20 个字符是纯随机的大写字母数字,在手机上输错一次就得从头来。
//
// 三条刻意的设计:
//  ① **解码器按需加载**(`import('jsqr')`)。它压出来几十 KB,而扫码是"一台手机一辈子可能
//     就用一两次"的事 —— 放进主包等于让每次打开都为它付一次流量。
//  ② 解码**不看视频原始分辨率**,先缩到长边 480。`getImageData` 是这条循环里最贵的一步,
//     而二维码在 480px 上早就够清楚了(实测 208px 的码离 20cm 一次就中)。
//  ③ 摄像头**必须由调用方 `stop()`**。不停的话状态栏那颗绿灯一直亮着 —— 一个"我以为已经
//     关了的摄像头"是这个功能唯一可能真正伤到人的地方。

export interface QrScan {
  /** 停掉摄像头 + 撤掉解码循环。调两次是安全的。 */
  stop(): void
}

/**
 * 开始扫码。`onHit` 拿到的是**码里的原文**(我们那张码里是完整 URL),识别到一次就不再
 * 往下扫,但摄像头仍然开着 —— 关它是调用方的事(见 {@link QrScan.stop})。
 *
 * 拿不到摄像头时**抛出一句人话**:失败的原因几乎全是"你点了不允许"或"这不是安全上下文",
 * 两者都得说清楚该怎么办,而不是一句"扫码失败"。
 */
export async function startQrScan(video: HTMLVideoElement, onHit: (text: string) => void): Promise<QrScan> {
  // ⚠️ `navigator.mediaDevices` 在**非安全上下文里根本不存在**(不是"调用时被拒")。
  //    我们这条链路是 HTTPS + 自签证书,点过 Safari 那张警告页之后就算安全上下文 ——
  //    真走到这一支时,多半是有人用 http:// 或某个 IP 直连开的页面。
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('这个页面用不了摄像头(得是 https 打开的)。把配对码输在下面就行。')
  }
  // ① 先取解码器再要摄像头:代码没到位就弹权限框,等于让人白授权一次。
  const { default: jsQR } = await import('jsqr')

  let stream: MediaStream
  try {
    // 后置摄像头(`ideal` 而不是 `exact`:iPad / 电脑上没有后置的话退回默认那个,
    // 而不是整个拿不到流)。
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    })
  } catch (e) {
    const name = (e as { name?: string })?.name
    throw new Error(
      name === 'NotAllowedError'
        ? '没允许用摄像头。在 Safari 地址栏左边的「ᴀA」→ 网站设置里把相机改成「允许」,或者直接输配对码。'
        : name === 'NotFoundError'
          ? '这台设备上没找到摄像头。把配对码输在下面吧。'
          : '打不开摄像头。把配对码输在下面吧。',
      { cause: e }
    )
  }

  video.srcObject = stream
  // iOS 上少了 `playsinline` 会**全屏接管播放**(整个页面被视频顶掉),而 `muted` 是
  // 自动播放的前提条件之一。两条都不是可选的。
  video.setAttribute('playsinline', '')
  video.muted = true
  try {
    await video.play()
  } catch {
    /* 自动播放被拦也无妨:下面那个循环读的是 videoWidth,画面在动就够了 */
  }

  const canvas = document.createElement('canvas')
  // `willReadFrequently`:我们每一帧都 getImageData,不声明的话浏览器会把这张画布放到
  // GPU 上,于是每次读回都要同步一次(Safari 上肉眼可见地卡)。
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  let stopped = false
  let timer = 0

  const tick = (): void => {
    if (stopped) return
    const w = video.videoWidth
    const h = video.videoHeight
    if (ctx && w > 0 && h > 0) {
      const scale = Math.min(1, 480 / Math.max(w, h)) // ② 解码不需要更多像素
      canvas.width = Math.round(w * scale)
      canvas.height = Math.round(h * scale)
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      // `dontInvert`:我们那张码一定是**黑底白字的反面**(qr.ts 写死了白底 #fff + 黑块
      // #000,不跟主题走),所以不必为"万一是反的"付双倍解码时间。
      const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
      if (hit?.data) {
        stopped = true // 认出来就不再往下扫(摄像头由调用方关)
        onHit(hit.data)
        return
      }
    }
    // ~6 帧/秒。再快没有意义(人的手也稳不到那个程度),而每一帧都是一次全图解码。
    timer = window.setTimeout(tick, 160)
  }
  timer = window.setTimeout(tick, 160)

  return {
    stop() {
      stopped = true
      clearTimeout(timer)
      for (const t of stream.getTracks()) t.stop()
      video.srcObject = null
    }
  }
}

/**
 * 从扫到的原文里取出配对码。
 *
 * 码里是完整 URL(`https://<地址>:<端口>/#p=XXXX`),所以这里顺带回答一个真会发生的问题:
 * **扫到的是不是这台电脑的码**。令牌是按 origin 存的(见 net.ts ②),拿 A 电脑的码在
 * B 的页面上兑换只会得到一句"配对码不对",而真正的原因是"你开错页面了" ——
 * 那种错误提示会让人在配对码上白折腾很久。
 */
export function readPairingQr(text: string, origin: string): { ok: true; code: string } | { ok: false; error: string } {
  const m = /[#&]p=([0-9A-HJKMNP-TV-Z]+)/i.exec(text)
  if (!m) {
    return { ok: false, error: '这不是 Selena 的配对码。扫电脑上 设置 → 连接 → 手机 里那张。' }
  }
  // 同一台电脑的码 = 前缀就是当前 origin。不带协议/端口的怪串一律当"不是这台"。
  if (/^https?:\/\//i.test(text) && !text.toLowerCase().startsWith(`${origin.toLowerCase()}/`)) {
    const other = /^(https?:\/\/[^/#?]+)/i.exec(text)?.[1] ?? ''
    return { ok: false, error: `这张码是给 ${other} 的,不是当前这个地址。在手机浏览器里打开那个地址再配对。` }
  }
  return { ok: true, code: m[1]!.toUpperCase() }
}
