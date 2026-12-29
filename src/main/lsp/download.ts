// ─────────────────────────────────────────────────────────────────────────────
// `download` 这一档:下一个二进制包,校验,拆开。**控制面和执行节点跑的是这同一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §16.3。接在 `install.ts` 里面。
//
// ## 四件必须做对的事
//
//  ① **钉死版本 + sha256 硬失败。** 没有这一条,这一档就是「往用户机器上落一个任意来源的
//     可执行文件」,而我们拿不出 TLS 之外的任何一道证据。对不上就**整个失败并说出口**,
//     不是"重试一次"也不是"警告一下继续"。
//  ② **按平台取产物。** 同一条 server 在四种机器上是四个完全不同的包。拿错一个的表现是
//     装得好好的、一跑 `Exec format error` —— 而安装流程全程零报错。
//  ③ **解包不许逃逸。** zip 走自带的 `unzip.ts`(路径是结构性安全的);tar 走系统 `tar`,
//     但解完要**核一遍**可执行文件真的落在 scratch 里面(GNU/bsd tar 默认都挡 `..`,
//     这一道是不信它)。
//  ④ **半成品不接到发现链上。** 同 `install.ts` 的纪律 ③:bin 软链只在全部成功之后才建。
//
// ## ⚠️ mac 上的 quarantine / 代码签名 —— **这台 Linux 沙箱验不了**
//
// `com.apple.quarantine` 这个扩展属性是**下载方自己打的**(Safari/Chrome 经 LaunchServices
// 打),不是系统自动加在任何新文件上。我们是用 `fetch` 自己写的文件,按这个机制推理
// **不该有**它 —— 但「按机制推理」和「在那台 mac 上量过」是两件事,而这台沙箱是 Linux,
// 连 `xattr` 都没有。所以:
//   · 这里**不调 `xattr -d`**。替用户摘掉一个安全机制必须是显式的、问过的动作,
//     不能是安装器顺手干的。
//   · 真要摘,得先在宿主机上量出"确实被打上了"再谈。见 §16.3 和任务清单里那一条。
//   · Apple Silicon 还有另一层:arm64 的可执行文件**必须有签名**(哪怕是 ad-hoc)才能跑,
//     没有的话是 SIGKILL,报错和"文件损坏"长得一样。上游 release 一般是签过的,
//     但这同样要在那台机器上实测。

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, rm, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import type { LspDownloadAsset, LspPlatform } from '../../shared/lsp'
import { unzipTo } from './unzip'

/**
 * 这台机器是哪一档。认不出来回 null。
 *
 * ⚠️ 不在 shared 里:渲染层没有 `process`。设置页要知道"这条在这台机器上有没有产物"的话,
 *    那个判断得由主进程算好了带过去,不能在渲染层自己算。
 */
export function thisPlatform(platform = process.platform, arch = process.arch): LspPlatform | null {
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : arch === 'x64' ? 'darwin-x64' : null
  if (platform === 'linux') return arch === 'arm64' ? 'linux-arm64' : arch === 'x64' ? 'linux-x64' : null
  return null
}

/**
 * 一趟下载**连续多久一个字节都不来**,才算它是挂了。
 *
 * ⚠️ 这里 2026-10-24 之前是一个 20 分钟的**总时长**上限。改掉的理由是宿主 mac 上的实测
 *    (§16.11 ③):那台机器下 kotlin 的 83MB 包只有 26KB/s,全下完要 54 分钟 ——
 *    总时长上限会把一个**正在正常前进**的下载掐掉,而且掐出来的失败和"真的卡死了"
 *    长得一模一样。要分开"慢"和"卡住"这两件事,量的就必须是**有没有在前进**,
 *    不是花了多久。每来一个 chunk 就重新上表,见下面 `arm()`。
 */
const STALL_TIMEOUT_MS = 90_000

/**
 * 兜底的总上限。1 字节/分钟那种病态的涓流总得有个头 —— 但它必须**远大于"慢"**,
 * 否则就退化成上面刚拆掉的那个毛病。
 */
const TOTAL_DEADLINE_MS = 60 * 60_000

/** 断了之后一共试几趟(含第一趟)。 */
const DOWNLOAD_ATTEMPTS = 4

/** 第 n 次重试前等多久。 */
const RETRY_BACKOFF_MS = [2_000, 6_000, 15_000]

/** 进度每涨这么多才报一次。按字节报的话一次安装能刷出几万行。 */
const PROGRESS_STEP = 2 * 1024 * 1024

/**
 * 把底层那些内部词翻成能照着做事的话。
 *
 * ⚠️ 这是实测逼出来的:宿主 mac 上 kotlin 那趟下到 20/83.2MB 断了,吐给用户的原话是
 *    **「下载失败:terminated」**。`terminated` 是 undici 在对端中途关连接时的内部措辞,
 *    它出现在安装失败卡上,用户既不知道发生了什么,也不知道下一步该干嘛 ——
 *    **失败是可见的,但不可行动**,正是本项目那条总病的另一个形状。
 */
export function explainNetError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  const cause = (e as { cause?: { code?: string } } | undefined)?.cause
  const code = cause?.code ?? (e as { code?: string } | undefined)?.code
  if (m === 'terminated' || code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')
    return '连接被对端掐断了(网络不稳,或者对面的 CDN 把挂太久的连接关了)'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析不了(断网了?还是要走代理?)'
  if (code === 'ECONNREFUSED') return '连不上对面(断网了?还是被防火墙挡了?)'
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return '连接超时'
  if (code && code.startsWith('ERR_TLS')) return `TLS 握手没过(${code})`
  if (code === 'CERT_HAS_EXPIRED') return '对面的证书过期了'
  return m
}

/** `bytes 20971520-87260000/87260001` → 87260001。认不出来回 0。 */
function totalFromContentRange(h: string | null): number {
  const n = Number(h?.split('/')[1])
  return Number.isFinite(n) && n > 0 ? n : 0
}

async function sizeOrZero(p: string): Promise<number> {
  try {
    return (await stat(p)).size
  } catch {
    return 0
  }
}

/** `got`:这一趟从网络上**收到**(不是落盘)的位置 —— 只拿来报「最远下到哪儿」,见下面 `farthest`。 */
type Attempt = { ok: true } | { ok: false; error: string; retryable: boolean; restart?: boolean; got?: number }

export interface DownloadDeps {
  onNote?: (note: string) => void
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  /** 单测拿它把退避等待抹掉。 */
  sleepImpl?: (ms: number) => Promise<void>
  /**
   * 停表的长度。**只有单测会传**,生产走 {@link STALL_TIMEOUT_MS}。
   *
   * ⚠️ 加这个缝是因为这一档最该验的那条断言 —— 「**慢**不该被当成**卡住**」—— 不传它
   *    就只能靠假时钟,而假时钟会把 `pipeline` 里那些真实的异步 I/O 一起搅进来,
   *    验出来的是"假时钟推得动吗",不是"停表量对了吗"。
   *    传 200ms 之后,一条"每 100ms 来一个字节、一共跑 1.2 秒"的下载和一条"开头来一下
   *    然后 500ms 没动静"的下载,**总时长差不多而结论必须相反** —— 这一对才是分辨力。
   */
  stallMs?: number
}

/**
 * 下一个文件到 `archive`,断了会**从断点接着下**。
 *
 * ## 续传为什么不削弱完整性
 *
 * 校验仍然是**整包一次 sha256**(在 `fetchAndUnpack` 里,这个函数回去之后才做)。
 * 续传只影响"这些字节是分几次到盘上的",不影响"最后盘上这坨东西是不是我们钉的那个"。
 * 所以这里**没有**引入任何分片校验,也不需要 —— 拼歪了的话整包 sha256 必然对不上,
 * 而那一条是硬失败。
 *
 * ## 哪些错值得再试
 *
 * 连接类的错、5xx、429 → 再试。4xx(除了 416)→ 不试,那是"这个东西就不对"。
 * 外面的 `signal` 取消 → 不试,那是用户自己按的。
 */
export async function downloadWithResume(
  url: string,
  archive: string,
  deps: DownloadDeps
): Promise<{ ok: true } | { ok: false; error: string }> {
  const say = (s: string): void => deps.onNote?.(s)
  const base = archive.split(/[\\/]/).pop() ?? 'download'
  const sleep = deps.sleepImpl ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)))
  const stallMs = deps.stallMs ?? STALL_TIMEOUT_MS
  const started = Date.now()

  const oneAttempt = async (from: number): Promise<Attempt> => {
    const ac = new AbortController()
    const onAbort = (): void => ac.abort()
    deps.signal?.addEventListener('abort', onAbort, { once: true })
    let stall: ReturnType<typeof setTimeout> | undefined
    let stalled = false
    // 提到 try 外面:catch 里要把"这一趟收到了多少"带出去。
    let got = 0
    // ⚠️ 每来一个 chunk 重上一次表。这一行就是"慢"和"卡住"的分界线。
    const arm = (): void => {
      clearTimeout(stall)
      stall = setTimeout(() => {
        stalled = true
        ac.abort()
      }, stallMs)
    }
    try {
      arm()
      const res = await (deps.fetchImpl ?? fetch)(url, {
        redirect: 'follow',
        signal: ac.signal,
        ...(from > 0 ? { headers: { Range: `bytes=${from}-` } } : {})
      })
      if (res.status === 416 && from > 0) {
        // 我们报的断点比对面那个文件还长。多半是上游把产物换了 —— 从头下,
        // 让后面那道整包 sha256 去把"换了"这件事说出来。
        return { ok: false, error: '续传起点越界(上游产物可能换了),从头下', retryable: true, restart: true }
      }
      if (!res.ok) {
        const msg = `HTTP ${res.status} ${res.statusText} ← ${url}`
        const retryable = res.status >= 500 || res.status === 429
        return { ok: false, error: retryable ? `${msg}(对面暂时不行)` : msg, retryable }
      }
      // ⚠️ **不重试**。200 却没有包体是一个结构性的回答(204/304/HEAD 那一类),
      //    不是网络抖动 —— 重试四趟要多花 23 秒,然后吐出一模一样的那句话。
      //    同 404 那条的理由:「这个东西就不对」再试多少次都一样。
      if (!res.body) return { ok: false, error: `${url} 没有回包体`, retryable: false }

      // 发了 Range 但对面回 200,说明它不认续传 —— 回包是整个文件,得从头盖掉。
      const resume = from > 0 && res.status === 206
      if (from > 0 && !resume) say(`对面不认断点续传,${base} 从头下`)

      const len = Number(res.headers.get('content-length') ?? 0)
      const total = resume
        ? totalFromContentRange(res.headers.get('content-range')) || (len ? from + len : 0)
        : len
      got = resume ? from : 0
      let lastSaid = got
      // 边下边数。⚠️ 用 Transform 而不是手搓一个 Readable + `pause/resume`:手搓那版要
      // 自己接背压,写错的表现是**几十 MB 的包在内存里堆着**,而这台机器只有 7GB。
      // 没有 content-length 时只说下了多少 —— 编一个百分比出来的话,它会在 90% 上停三分钟。
      const counting = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          arm()
          got += chunk.length
          if (got - lastSaid >= PROGRESS_STEP) {
            lastSaid = got
            say(total ? `下载 ${base} ${mb(got)}/${mb(total)}MB` : `下载 ${base} ${mb(got)}MB`)
          }
          cb(null, chunk)
        }
      })
      await pipeline(
        Readable.fromWeb(res.body as never),
        counting,
        createWriteStream(archive, { flags: resume ? 'a' : 'w' })
      )
      return { ok: true }
    } catch (e) {
      if (deps.signal?.aborted) return { ok: false, error: '取消了', retryable: false }
      if (stalled)
        return {
          ok: false,
          error: `连着 ${Math.round(stallMs / 1000)} 秒一个字节都没来`,
          retryable: true,
          got
        }
      return { ok: false, error: explainNetError(e), retryable: true, got }
    } finally {
      clearTimeout(stall)
      deps.signal?.removeEventListener('abort', onAbort)
    }
  }

  let have = 0
  // 「最远下到哪儿」—— 历次尝试里从网络**收到**的最大位置。⚠️ 不能拿 `have` 充数:`have` 是
  // **此刻盘上**的字节数(续传起点必须用它,见下面),它会往回掉 —— 对面不认 Range 回 200 时
  // 这一趟以 'w' 截断从头写,要是紧接着连接就断、那段还没落盘,`have` 就成了 0,报错说
  // 「一个字节都没下下来」,而前面几趟明明每趟都下到了 3MB(download.test 那条间歇红的真因)。
  // 这句话要告诉人的是"网络是通的",那是收到了多少,不是盘上剩多少。
  let farthest = 0
  let last = ''
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
    if (deps.signal?.aborted) return { ok: false, error: '取消了' }
    if (Date.now() - started > TOTAL_DEADLINE_MS) {
      return {
        ok: false,
        error: `下载超过 ${Math.round(TOTAL_DEADLINE_MS / 60_000)} 分钟还没下完(最远 ${mb(Math.max(farthest, have))}MB)—— 这网络下不动这个包 ← ${url}`
      }
    }
    if (attempt > 0) {
      const wait = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]
      const where = have > 0 ? `,已下 ${mb(have)}MB,从断点接着下` : ''
      say(`${last} —— ${Math.round(wait / 1000)} 秒后重试(第 ${attempt + 1}/${DOWNLOAD_ATTEMPTS} 趟${where})`)
      await sleep(wait)
      if (deps.signal?.aborted) return { ok: false, error: '取消了' }
    }

    const r = await oneAttempt(have)
    if (r.ok) return { ok: true }
    if (!r.retryable) return { ok: false, error: `下载失败:${r.error}` }
    last = r.error
    farthest = Math.max(farthest, r.got ?? 0)
    // 续传起点取**盘上真实的字节数**,不取我们自己数的 —— 管道中途断的时候,
    // 数过的和落盘的不一定一样多,而差这几个字节会让整包 sha256 莫名其妙地对不上。
    have = r.restart ? 0 : await sizeOrZero(archive)
    farthest = Math.max(farthest, have)
  }
  const far = farthest > 0 ? `最远下到 ${mb(farthest)}MB` : '一个字节都没下下来'
  return { ok: false, error: `下载失败:${last}(重试 ${DOWNLOAD_ATTEMPTS} 趟都没成,${far})← ${url}` }
}

export interface FetchAndUnpackDeps {
  /** 干活的空目录。调用方负责它是干净的。 */
  scratchDir: string
  onNote?: (note: string) => void
  signal?: AbortSignal
  /** 单测拿它换掉真网络。 */
  fetchImpl?: typeof fetch
  /**
   * 下面两个都只给单测用,整段理由在 {@link DownloadDeps}。
   *
   * ⚠️ 不转发这两个的后果不是"测不到",是**一条验 5xx 的用例要真等 23 秒退避**然后
   *    超时失败 —— 看起来像产品坏了。2026-10-24 踩过。
   */
  sleepImpl?: (ms: number) => Promise<void>
  stallMs?: number
}

export type FetchAndUnpackResult =
  | { ok: true; binAbs: string }
  | { ok: false; error: string }

function mb(n: number): string {
  return (n / 1048576).toFixed(1)
}

/**
 * 下 + 校验 + 拆,回「可执行文件的绝对路径」。**不建软链、不 chmod**,那是调用方的事
 * (纪律 ④:接到发现链上必须是最后一步)。
 */
export async function fetchAndUnpack(
  asset: LspDownloadAsset,
  deps: FetchAndUnpackDeps
): Promise<FetchAndUnpackResult> {
  const bad = (error: string): FetchAndUnpackResult => ({ ok: false, error })
  const say = (s: string): void => deps.onNote?.(s)

  // 文件名从 URL 末段取,但**只留安全字符** —— URL 是我们自己编译进去的常量,这一道
  // 是防"将来有人把它做成可配置的"而不是防现在。
  const base = (asset.url.split('/').pop() ?? 'download').replace(/[^A-Za-z0-9._-]/g, '_')
  const archive = join(deps.scratchDir, base)

  // ── 下 ────────────────────────────────────────────────────────────────────
  await mkdir(deps.scratchDir, { recursive: true })
  // ⚠️ 先把可能剩下的半截抹掉。续传只在**这一次安装的几趟重试之间**成立;
  //    上一次失败的安装留下的残骸和这次不一定是同一个产物,接着下会拼出一坨
  //    校验必然对不上的东西 —— 白下一遍,而且报出来的是"校验和对不上",指向完全错的方向。
  await rm(archive, { force: true })
  say(`下载 ${base}`)
  const dl = await downloadWithResume(asset.url, archive, {
    ...(deps.onNote ? { onNote: deps.onNote } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleepImpl ? { sleepImpl: deps.sleepImpl } : {}),
    ...(deps.stallMs !== undefined ? { stallMs: deps.stallMs } : {})
  })
  if (!dl.ok) return bad(dl.error)

  // ── 校验 ──────────────────────────────────────────────────────────────────
  //
  // ⚠️ 对不上就是**整个失败**,而且要把两串都打出来。只说"校验失败"的话,下次再遇到
  //    分不清是上游换了产物(该升版本)还是真被人动过(该停手)。
  say('核对校验和')
  const got = await sha256File(archive)
  if (got !== asset.sha256) {
    return bad(
      `校验和对不上 —— 下来的东西不是我们钉的那个版本。\n` +
        `  期望 ${asset.sha256}\n  实得 ${got}\n  来源 ${asset.url}`
    )
  }

  // ── 拆 ────────────────────────────────────────────────────────────────────
  const pkg = join(deps.scratchDir, 'pkg')
  await mkdir(pkg, { recursive: true })
  say('解包')
  try {
    switch (asset.unpack) {
      case 'raw':
        // 下下来就是可执行文件本身。
        return { ok: true, binAbs: archive }
      case 'gz': {
        // 单文件 gzip(taplo 那种),不是 tar.gz。解开就是可执行文件。
        const out = join(pkg, base.replace(/\.gz$/, ''))
        await pipeline(createReadStream(archive), createGunzip(), createWriteStream(out))
        return { ok: true, binAbs: out }
      }
      case 'zip':
        // 自带的解包器。`unzip` 这个命令**不能假设存在**(本沙箱就没有)—— 见 unzip.ts 文件头。
        await unzipTo(archive, pkg)
        break
      case 'tar.gz':
      case 'tar.xz':
        // tar 不同:mac 自带 bsdtar、Linux 自带 GNU tar,两边都认 .gz/.xz。
        // `-xf` 不写 `z`/`J`:两种 tar 都会自己认压缩法,写死反而在某些实现上失败。
        await runTar(['-xf', archive, '-C', pkg], deps.signal)
        break
    }
  } catch (e) {
    return bad(`解包失败(${asset.unpack}):${(e as Error).message}`)
  }

  // ── 认哪个是可执行文件 ────────────────────────────────────────────────────
  if (!asset.binPath) {
    return bad(`这条产物是 ${asset.unpack} 包,却没写 binPath —— 清单生成有问题(重跑生成器)`)
  }
  // ⚠️ 这一道是**不信 tar**:GNU/bsd tar 默认都挡 `..`,但"默认都挡"不是"一定挡",
  //    而且 binPath 本身万一被写坏(`../../../../usr/bin/sh`)就直接接出去了。
  const binAbs = resolve(pkg, asset.binPath)
  const rel = relative(pkg, binAbs)
  if (isAbsolute(rel) || rel === '' || rel.split(sep)[0] === '..') {
    return bad(`binPath「${asset.binPath}」指到了解包目录之外 —— 拒绝`)
  }
  try {
    const st = await stat(binAbs)
    if (!st.isFile()) return bad(`包里的「${asset.binPath}」不是个文件`)
  } catch {
    return bad(`包里没有「${asset.binPath}」—— 上游换了打包结构,重跑清单生成器`)
  }
  return { ok: true, binAbs }
}

/** 流式算 sha256。几十 MB 的包不往内存里塞。 */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve_, reject) => {
    const h = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve_(h.digest('hex')))
  })
}

function runTar(args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve_, reject) => {
    const c = spawn('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    c.stderr.on('data', (b: Buffer) => (err += b.toString().slice(0, 2000)))
    const onAbort = (): void => {
      c.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = (fn: () => void): void => {
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    // spawn 本身失败(这台机器上没有 tar)要走同一个出口,否则这个 Promise 永远不 settle。
    c.on('error', (e) => done(() => reject(new Error(`起不了 tar:${e.message}`))))
    c.on('close', (code) =>
      done(() => (code === 0 ? resolve_() : reject(new Error(`tar 退出码 ${code}:${err.trim().slice(-400)}`))))
    )
  })
}

/** 把解出来的文件变成可执行的。`chmod` 失败不吞 —— 不可执行的 server 是起不来的。 */
export async function makeExecutable(path: string): Promise<void> {
  await chmod(path, 0o755)
}

/** 装坏了要把 scratch 整个清掉。半成品留在那儿会让下一次装读到脏目录。 */
export async function wipe(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

/** 单测要的内部件。 */
export const __testing = {
  STALL_TIMEOUT_MS,
  TOTAL_DEADLINE_MS,
  DOWNLOAD_ATTEMPTS,
  RETRY_BACKOFF_MS,
  PROGRESS_STEP,
  runTar
}
