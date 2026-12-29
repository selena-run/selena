// 从一路进程的输出里认出「它在这个地址上听着呢」。
//
// 两个调用点共用同一份:
//   · src/main/devserver.ts —— 「实时预览」自己 spawn 的那路(老路);
//   · src/main/terminal.ts  —— 项目工具条起的 pty(I 组:探到端口就自动开一个预览 tab)。
// 分成两份写过一次就一定会漂:pty 那边真机上遇到的 0.0.0.0 / ANSI 收尾码,老路是靠
// `BROWSER=none` + vite 的固定格式侥幸躲过去的,不是它判得更准。
//
// ⚠️ 这里**只做识别,不做授权**。`isAllowedPreviewUrl`(main/preview.ts)才是那道闸 ——
// 这份认出来的东西仍然要过它。所以下面的重写(0.0.0.0 → 127.0.0.1)是为了让一个**本来
// 就合法**的地址能被那道闸认出来,不是绕过它。

/**
 * 一条本机监听地址。
 *
 * 几处刻意的写法:
 *  · 带上 path —— 有的服务打印 `http://localhost:8080/app/`,砍掉就加载到错的页面;
 *  · path 里排掉控制字符(`\x00-\x1f`)—— pty 输出的行尾是 `\x1b[0m`,不排掉会被吞进 URL;
 *  · 也排掉 `'"<>)]` —— 日志里常写成 `(http://localhost:3000)` 或 `"http://…"`;
 *  · `0.0.0.0` 一起认(python -m http.server / flask / 大量 go 服务都这么打),
 *    但要经 {@link normalizeLocalUrl} 重写成 127.0.0.1 才能过预览那道闸。
 *
 * ⚠️ 它要求 `:` 后**紧跟**数字 —— 所以喂进来的文本必须先过 {@link stripAnsi}。见那儿的头注。
 */
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s'"<>)\]\x00-\x1f]*)?/i

/**
 * CSI 转义序列(`\x1b[` + 参数 + 终止字节)。**只剥 CSI**:OSC(`\x1b]…`)里可能就装着一条
 * URL(OSC 8 超链接),按序列剥会把它一起吞掉;而 OSC 落在 URL 之外时,上面那条正则的
 * 控制字符排除本来就兜得住。
 */
const CSI_RE = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g

/** 块尾一个**还没收尾**的 CSI 片段(`\x1b` / `\x1b[` / `\x1b[1`)。 */
const PARTIAL_CSI_RE = /\x1b(?:\[[0-9;:?]*[ -/]*)?$/

/** 攒到这么长还没收尾就不当它是转义序列了 —— 免得一段二进制垃圾里的孤立 `\x1b` 把尾巴撑爆。 */
const MAX_PARTIAL = 32

/**
 * 剥掉 ANSI 颜色码,**并且**把块尾那个没收尾的片段单独交回来。
 *
 * ## 为什么非剥不可(2026-08-21 的真机 bug)
 *
 * vite 的 `colorUrl` 是 `url.replace(/:(\d+)\//, ":" + bold(port) + "/")` —— 它把**端口号**
 * 单独加粗,于是 pty 里真正流过来的字节是:
 *
 * ```
 * \x1b[36mhttp://localhost:\x1b[1m4173\x1b[22m/\x1b[39m
 * ```
 *
 * `localhost:` 后面紧跟的是 ESC 而不是数字,`LOCAL_URL_RE` 当场失配 ⇒ 一条 `run:url` 都不发
 * ⇒ 「服务起来了,预览死活不出现」。而三层测试全绿:单测和 e2e 夹具喂的都是纯文本,`picocolors`
 * 只在 stdout 是 TTY 时上色 —— 管道里没色,pty 里有色,**唯独真机走的是有色那条**。
 *
 * 所以修在这一层(剥色)而不是把正则改成"容忍 ESC":后者要为每一处可能被插色的位置(scheme、
 * host、端口、path)各写一遍容忍,而 dev server 上色的花样只会越来越多。
 *
 * ## pending 是干什么的
 *
 * pty 会把 `\x1b[1m` 切成 `\x1b[` + `1m` 两块。剥的时候前半截不匹配完整 CSI,留在文本里就成了
 * `localhost:\x1b[` —— 又是一次失配,而且这次是**偶发**的(只在机器忙时切在那儿),最难查。
 * 所以块尾没收尾的片段原样交回,由调用方拼到下一块前面再剥。
 */
export function stripAnsi(text: string): { text: string; pending: string } {
  const m = PARTIAL_CSI_RE.exec(text)
  const partial = m && m[0].length <= MAX_PARTIAL ? m[0] : ''
  const head = partial ? text.slice(0, text.length - partial.length) : text
  return { text: head.replace(CSI_RE, ''), pending: partial }
}

/** 结尾这些标点几乎一定是句子的、不是 URL 的(`见 http://localhost:3000。`)。 */
const TRAILING_PUNCT_RE = /[.,;:!?、。,;:!?]+$/

/**
 * `0.0.0.0` 是「所有网卡」,不是一个能打开的主机名 —— 浏览器上等价于 127.0.0.1。
 * 不重写的话预览那道闸(只认 localhost / 127.0.0.1 / [::1])会把它整条拒掉,
 * 表现是「服务明明起来了,预览却一直不出现」。
 */
export function normalizeLocalUrl(url: string): string {
  return url.replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/i, '$1127.0.0.1')
}

/** 一段文本里的第一条本机监听地址(已剥色、已重写、已剥尾部标点);没有 → null。 */
export function findLocalUrl(text: string): string | null {
  // 一次性喂进来的整段文本,块尾那个没收尾的片段无人可拼,丢掉。
  const m = LOCAL_URL_RE.exec(stripAnsi(text).text)
  if (!m) return null
  const cleaned = m[0].replace(TRAILING_PUNCT_RE, '')
  return cleaned ? normalizeLocalUrl(cleaned) : null
}

/** 留多长的尾巴。够放下一整条带 path 的 URL,又不至于把整份输出攒在内存里。 */
const TAIL = 256

/**
 * pty 的输出是**一块一块**来的,一条 URL 完全可能被切在两块之间 —— 逐块扫会出两种错,
 * 两种都只在机器忙、输出多的时候偶发,是最难查的那类:
 *
 *  ① **整条漏掉**:`http://localho` / `st:5173/` 被切成两块,哪一块都不匹配。
 *     修法是留一截尾巴拼到下一块前面再扫。
 *  ② **更坏 —— 认成一个假端口**:切点落在端口数字中间(`…:517` / `3/`),`\d{2,5}` 会
 *     在块尾心满意足地收工,于是预览打开 `http://localhost:517`,一个没人在听的端口。
 *     修法是:命中**紧贴块尾**时不算数,留着等下一块。dev server 打完地址后面必定还有
 *     `\x1b[0m\r\n`,下一块(哪怕只有一个换行)就会把它补全 —— 代价只是延后一块。
 *
 * 返回的闭包在**第一次**扫到之后就一直返回 null —— 「只抓第一条」这条闸做在这儿,
 * 而不是留给调用方(vite 启动横幅里 Local / Network 两行都带地址,调用方各写各的
 * 判重必然有一处忘掉)。
 */
export function createUrlSniffer(): (chunk: string) => string | null {
  /** 已经剥过色的尾巴。 */
  let tail = ''
  /** 上一块结尾那个没收尾的转义片段,**原样**留着拼到下一块前面(见 {@link stripAnsi})。 */
  let pending = ''
  let done = false
  return (chunk: string): string | null => {
    if (done || !chunk) return null
    const stripped = stripAnsi(pending + chunk)
    pending = stripped.pending
    const text = tail + stripped.text
    const m = LOCAL_URL_RE.exec(text)
    // 命中,且后面还有字符 ⇒ 这条已经完整了(见上面的 ②)。
    if (m && m.index + m[0].length < text.length) {
      const cleaned = m[0].replace(TRAILING_PUNCT_RE, '')
      if (cleaned) {
        done = true
        tail = ''
        pending = ''
        return normalizeLocalUrl(cleaned)
      }
    }
    tail = text.length > TAIL ? text.slice(-TAIL) : text
    return null
  }
}
