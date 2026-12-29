// 宿主 mac 上的一次性批量验收 —— P1-b(sourcekit)/ P5-c(toolchain 档)/ P5-d(A′ 档)。
//
// 为什么是一个脚本而不是三趟:每一趟 `run_on_host` 都会弹一张卡打断用户。三期欠的
// 实测是同一类事(「这台机器上到底有没有」+「真装一次」+「真起来握个手」),合成一趟。
//
// 跑法(在那台 mac 的镜像根下):
//   npx tsx scripts/_lsp-host-acceptance.ts
//
// ## 它验什么,不验什么
//
// 每一节都遵守同一条:**「装上了」和「能起来」是两件事**,而这个项目反复踩的就是
// 后者坏了、前者还在说成功。所以每一条真装的后面都**必须**跟一次真握手 —— 收到
// `initialize` 的 `result` 才算过,文件在不在不算。
//
// ⚠️ 2026-10-24 这个脚本从「装上了 + 起得来」往前推了一格,多了**真跳一次**(A5 / C3)。
//    理由是同一条病的下一层:`initialize` 握手只证明进程在说 LSP,**不证明它认得这个
//    工程** —— sourcekit-lsp 在没有编译数据库时照样握手成功、照样回一份空的
//    `textDocument/definition`,而空结果在屏幕上长得和「这儿没有定义」一模一样。
//    这两节走的是**产品自己那条路**(`specsFor` → `specsForFile` → `askDefinition`),
//    不是自己拼 LSP 报文 —— 自己拼的话验的是「server 行不行」,而要验的是「我们这条链行不行」。
//
// 不验的:
// · dotnet 那两条(csharp / fsharp)—— 这台 mac 上没有 dotnet。**那恰恰是个读数**:
//   `isInstallable` 必须回 false(按钮不画),下面 A2 节把它当成断言验。
//
// ── 这个脚本会在那台 mac 上留下什么(2026-10-24)────────────────────────────────
// 除了 `.selena-out/`,只有一样:`ios/buildServer.json`(C2 节跑 `xcode-build-server
// config` 写的)。它是 sourcekit-lsp 的工程描述,**已进 .gitignore**,删掉就回到跑之前。
// 其余一切(kotlin / cmake / ruby 的安装)都落在 `mkdtemp` 的临时目录里,跑完就 rm。
//
// 产出写 `.selena-out/lsp-host-acceptance.json`(同步那一步的排除项里,活得下来)。

import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import type {
  LspDefinitionResult,
  LspRuntime,
  LspRuntimeTrouble,
  LspServerSpec,
  LspToolchain
} from '../src/shared/lsp'
import { LSP_RUNTIME_HOME_ENV } from '../src/shared/lsp'
import {
  installServer,
  isInstallable,
  probeRuntimes,
  probeToolchains,
  resolveRuntimeBin
} from '../src/main/lsp/install'
import { builtinSpecs, findRoot, resolveCommand, specsForFile } from '../src/main/lsp/catalog'
import { askDefinition, missingCompileDb, specsFor } from '../src/main/lsp/ask'
import { LspPool } from '../src/main/lsp/pool'
import { knownServers } from '../src/main/lsp/known'
import { thisPlatform } from '../src/main/lsp/download'

type Probed = {
  toolchains: LspToolchain[]
  runtimes: Partial<Record<LspRuntime, string>>
  problems: Partial<Record<LspRuntime, LspRuntimeTrouble>>
}

const REPO = resolve(import.meta.dirname, '..')
const out: Record<string, unknown> = {}
const fails: string[] = []

function note(k: string, v: unknown): void {
  out[k] = v
  console.log(`  ${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`)
}
function check(name: string, cond: boolean, detail: string): void {
  console.log(`  ${cond ? '✅' : '❌'} ${name} —— ${detail}`)
  out[`check:${name}`] = { pass: cond, detail }
  if (!cond) fails.push(`${name}:${detail}`)
}

/**
 * 真起一次进程发 `initialize`,回 server 自报的名字(拿不到就回 null)。
 *
 * ⚠️ 这一步是整个脚本的要害。前面每一步都可以"成功"而这一步失败 —— 那正是
 *    P5-d 整期在打的那种病(装好了,是个哑巴)。
 */
function handshake(bin: string, args: string[] = [], timeoutMs = 60_000): Promise<string | null> {
  return new Promise((resolve_) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let buf = ''
    let err = ''
    let done = false
    const finish = (v: string | null): void => {
      if (done) return
      done = true
      child.kill('SIGKILL')
      if (!v && err) console.log(`     stderr 尾部:${err.slice(-300)}`)
      resolve_(v)
    }
    child.stdout.on('data', (b: Buffer) => {
      buf += b.toString()
      if (/"result"\s*:/.test(buf)) {
        const name = /"name"\s*:\s*"([^"]+)"/.exec(buf)
        finish(name?.[1] ?? '(有 result,但没报 serverInfo.name)')
      }
    })
    child.stderr.on('data', (b: Buffer) => (err += b.toString()))
    child.on('error', (e) => {
      err += String(e)
      finish(null)
    })
    setTimeout(() => finish(null), timeoutMs)

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { processId: process.pid, rootUri: null, capabilities: {} }
    })
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  })
}

/** known.ts 里那条条目的 spec(拿真的,不自己编 —— 编的话验的是我的手抄件)。 */
function known(id: string): LspServerSpec {
  const e = knownServers().find((x) => x.spec.id === id)
  if (!e) throw new Error(`known.ts 里没有 ${id}`)
  return e.spec
}

// ── 真跳一次(2026-10-24 新增,A5 / C3 两节共用)────────────────────────────────

/**
 * 文件里第 `nth` 次出现 `needle` 的位置,1-based 行列,**列落在标识符中间**。
 *
 * ⚠️ 为什么要现找,不把行号写死:写死的行号在这两个文件被编辑过之后**仍然是合法的
 *    行号**,于是脚本会去问一个完全无关的位置,然后把"那儿本来就没有定义"报成
 *    "跳转坏了"。`+2` 是落到标识符第三个字符上 —— 落在第一个字符上的话,
 *    有些 server 会把它判成前一个 token 的尾。
 */
async function siteOf(
  abs: string,
  needle: string,
  nth = 0
): Promise<{ line: number; column: number; text: string } | null> {
  const text = await readFile(abs, 'utf-8')
  const lines = text.split('\n')
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    let from = 0
    for (;;) {
      const at = lines[i].indexOf(needle, from)
      if (at < 0) break
      if (seen++ === nth) return { line: i + 1, column: at + 3, text }
      from = at + 1
    }
  }
  return null
}

/**
 * 走**产品自己那条路**问一次跳定义:`specsFor` → `specsForFile` → `askDefinition`。
 *
 * ⚠️ 不自己拼 LSP 报文。自己拼的话验的是「这台机器上的 server 行不行」,而这一期
 *    真正欠的是「**我们这条链**行不行」—— 条目匹配、`findRoot`、`resolveCommand`、
 *    池子、路径折算,每一格都能单独坏掉,而坏掉的表现全都是"按 ⌥. 什么都没发生"。
 *
 * ⚠️ 允许重试,而且把"第几次才答上来"当读数记下来。冷启动的 server(kotlin 要先
 *    索引一遍 JDK)第一次 `definition` 常常撞上 `DEFAULT_REQUEST_TIMEOUT_MS`,
 *    回的是**空结果**——和"这儿没有定义"长得一模一样。不分开记的话,一次超时会被
 *    写成"跳转功能不可用",而那是假的;反过来只重试不记次数,又会把"要等三轮才跳得动"
 *    这个真代价藏掉。
 */
async function jump(o: {
  root: string
  abs: string
  line: number
  column: number
  text: string
  userDataDir: string
  pool: LspPool
  tries?: number
  /**
   * 要并进来的 `known.ts` 条目 id。
   *
   * ⚠️ kotlin 这类**不在 `builtinSpecs()` 里**的条目必须从这儿进来 —— 真实用户是在
   *    设置页「添加语言」把它写进 `servers.json` 的 `added`,而这个脚本用的是一个
   *    临时 userDataDir(里面什么都没有)。不传的话 `specsForFile` 一条都匹配不上,
   *    跳转回空 —— 而那个空会被读成「kotlin 跳不动」,其实是脚本自己没把条目带进来。
   */
  extraIds?: string[]
}): Promise<{ res: LspDefinitionResult; attempt: number } | { res: null; attempt: 0; why: string }> {
  const { specs } = await specsFor(o.root, o.userDataDir, o.extraIds ?? [])
  const matched = specsForFile(specs, o.abs)
  if (matched.length === 0) return { res: null, attempt: 0, why: `没有条目认领 ${o.abs}` }
  const site = {
    root: o.root,
    absPath: o.abs,
    specs: matched,
    userDataDir: o.userDataDir,
    pool: o.pool,
    gateOf: () => 'on' as const
  }
  const req = { path: relative(o.root, o.abs), line: o.line, column: o.column, text: o.text }
  let last: LspDefinitionResult = { locations: [], asked: [], problems: [] }
  const tries = o.tries ?? 3
  for (let i = 1; i <= tries; i++) {
    last = await askDefinition(site, req)
    if (last.locations.length) return { res: last, attempt: i }
    if (i < tries) await new Promise((r) => setTimeout(r, 5_000))
  }
  return { res: last, attempt: tries }
}

/** 跳转结果里**有没有一条**落在 `wantFile` 的 `wantLine` 行上。 */
function landsOn(res: LspDefinitionResult, wantFile: string, wantLine: number): boolean {
  return res.locations.some((l) => l.path.endsWith(wantFile) && l.line === wantLine)
}

async function section0(): Promise<Probed> {
  console.log('\n【0】这台机器上有什么 —— 两份探测的真实读数')
  const toolchains = await probeToolchains()
  const { versions: runtimes, problems } = await probeRuntimes()
  note('platform', thisPlatform())
  note('toolchains', toolchains)
  note('runtimes', runtimes)
  note('runtimeProblems', problems)

  // ── 这一趟跑的到底是不是新代码 ──────────────────────────────────────────────
  //
  // ⚠️ 宿主执行那条通道有一个真踩过的坑:同步那一步要是复用了旧镜像,**编译成功、
  //    输出正常,跑的却是几十分钟前的源码**。
  //    所以这里打两个只有 2026-10-24 那版才有的值当版本戳 —— 它俩不对,
  //    下面所有读数一概不算数。
  const rubyNeed = known('ruby').install?.kind === 'toolchain' ? known('ruby').install : undefined
  note('版本戳:ruby.needsRuntime', rubyNeed && 'needsRuntime' in rubyNeed ? rubyNeed.needsRuntime : '(没有 —— 旧代码!)')
  const cmakeI = known('cmake').install
  note('版本戳:cmake.extraPkgs', cmakeI?.kind === 'toolchain' ? (cmakeI.extraPkgs ?? '(没有 —— 旧代码!)') : '?')

  // ── 2026-10-24 新增:`JAVA_HOME` 那条口径(§16.12 ④)─────────────────────────
  //
  // 10-24 那趟:kotlin 下完了、解包好、可执行文件在,起来报
  // `JAVA_HOME is set to an invalid directory`。我们探的是 PATH 上的 java(真的能跑),
  // 启动脚本用的是 `$JAVA_HOME/bin/java`(不存在)。**两个 java 不是同一个**。
  //
  // 这几行记的是这台机器此刻到底是哪种状态 —— 它决定了下面 kotlin 那一节该验哪条路。
  const javaHome = (process.env[LSP_RUNTIME_HOME_ENV.jvm ?? 'JAVA_HOME'] ?? '').trim()
  note('JAVA_HOME 原值', javaHome || '(没设)')
  note('JAVA_HOME/bin/java 在不在', javaHome ? existsSync(join(javaHome, 'bin', 'java')) : '(没设)')
  const picked = resolveRuntimeBin('jvm', process.env)
  note('按启动脚本的口径,我们会跑哪个 java', 'problem' in picked ? picked : picked.bin)
  // ⚠️ 分辨力:`JAVA_HOME` 设了但底下没有 java 的时候,**不许**还能探到版本号 ——
  //    探到了就说明代码退回 PATH 了,而那正是 10-24 那个 bug 的原样复现。
  if (javaHome && !existsSync(join(javaHome, 'bin', 'java'))) {
    check(
      'JAVA_HOME 坏了 ⇒ 探测不退回 PATH',
      runtimes.jvm === undefined && problems.jvm?.problem === 'home-invalid',
      `versions.jvm=${runtimes.jvm} problems.jvm=${JSON.stringify(problems.jvm)}`
    )
  } else {
    check('JAVA_HOME 没毛病 ⇒ 不该报 problem', problems.jvm === undefined, JSON.stringify(problems.jvm))
  }

  // ⚠️ 这一条挡的是「只读 stdout」那种实现:`java -version` 打在 stderr,读错流的话
  //    这里是 `{}`,而**在没有 java 的机器上也是 `{}`** —— 两种情况分不开。所以要
  //    对着 `java -version` 的真实输出核,不是只看非空。
  //
  // ⚠️ 跑的是 `picked` 挑出来的那个 java,**不是** PATH 上的裸 `java`。写成裸 `java`
  //    的话,一台 `JAVA_HOME` 指向另一个 JDK 的机器上这条会红,而红的原因是对照组
  //    自己用错了口径 —— 那种红会被读成"探测坏了"。
  const javaBin = 'problem' in picked ? null : (picked.bin ?? 'java')
  const real = await new Promise<string>((res) => {
    if (!javaBin) return res('')
    const c = spawn(javaBin, ['-version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let s = ''
    c.stdout.on('data', (b: Buffer) => (s += b))
    c.stderr.on('data', (b: Buffer) => (s += b))
    c.on('error', () => res(''))
    c.on('close', () => res(s))
  })
  note('java -version 原文', real.split('\n')[0] ?? '(没有 java)')
  const m = /version "([^"]+)"/.exec(real)
  if (m) {
    const cut = m[1].split(/[_+-]/)[0]
    const segs = cut.split('.')
    const want = segs[0] === '1' && segs.length > 1 ? segs.slice(1).join('.') : cut
    check('probeRuntimes 和真 java 对得上', runtimes.jvm === want, `探到 ${runtimes.jvm} / 真实 ${want}`)
  } else {
    check('没有 java 时 probeRuntimes 不编', runtimes.jvm === undefined, `jvm=${runtimes.jvm}`)
  }
  return { toolchains, runtimes, problems }
}

async function sectionA(ctx: Probed): Promise<void> {
  console.log('\n【A】P5-d:A′ 档 —— kotlin 真装 + 真握手')
  const spec = known('kotlin')
  const plat = thisPlatform()

  // A1:闸在画按钮之前。**这台机器该不该画,取决于探到的是哪一态** ——
  //     2026-10-24 之前这里写死成"该画"(那会儿探测从 PATH 拿到 java 25.0.3)。
  //     现在同口径探测认出 JAVA_HOME 指着一个不存在的目录 ⇒ 正确结果是**不画**。
  //     继续写死"该画"的话,这条断言会把修复本身报成回归 —— 期望必须跟着 problems 走。
  const trouble = ctx.problems.jvm
  const can = isInstallable(spec, plat, ctx.toolchains, ctx.runtimes)
  if (trouble) {
    check(
      'JAVA_HOME 坏着 ⇒ kotlin 不该画按钮',
      !can,
      `problem=${trouble.problem} detail=${trouble.detail} jvm=${ctx.runtimes.jvm}`
    )
  } else {
    check('kotlin 在这台机器上可装', can, `platform=${plat} jvm=${ctx.runtimes.jvm}`)
  }
  // A2:对照组 —— 把运行时那一格抽掉(假装那台机器没有 java / 没问出来),必须立刻不可装。
  //     没有这个对照组的话,上面那条绿得毫无分辨力(它可能只是在验"有产物")。
  check('对照组:没有 jvm ⇒ 不可装', !isInstallable(spec, plat, ctx.toolchains, {}), '{}')
  check('对照组:没问出来 ⇒ 不可装', !isInstallable(spec, plat, ctx.toolchains, undefined), 'undefined')

  // A3:真装。83MB,给 10 分钟。
  // ⚠️ **只在闸说可以装的时候才装** —— 不是为了省事,是因为"闸说不行我还是装了"
  //    会把这个脚本变成一个绕过产品逻辑的旁路,验出来的东西不代表用户点按钮的结果。
  //    (顺带:这让这个脚本在没有 JVM 的机器上也能完整跑一遍,不会白下 83MB。)
  if (!can) {
    note('kotlin 跳过真装', '闸说这台机器装不了 —— 这本身就是读数')
    // ⚠️ 闸说不行,**还是要真跑一次**。理由和 sectionB 的 ruby 那条一样:
    //    `isInstallable` 在生产里没有调用方(只有界面和这个脚本),所以"界面不画按钮"
    //    证明不了"主进程也拦得住"。而 §16.12 ④ 这条的重点恰恰在那句话**说了什么** ——
    //    说成「这台机器上没有 Java」的话,一个装着 JDK 25 的人会去再装一个 JDK。
    const gateDir = await mkdtemp(join(tmpdir(), 'lsp-acc-kt-gate-'))
    const t = Date.now()
    const gated = await installServer(spec, { userDataDir: gateDir })
    const secs = (Date.now() - t) / 1000
    const err = gated.ok ? '' : String(gated.error)
    note('kotlin 被拦下的原话', err)
    check('kotlin:闸说不能装,真跑也被拦住', !gated.ok, err)
    check('kotlin:拦下来是秒级的,不是下完 83MB 才发现', secs < 15, `${secs.toFixed(1)} 秒`)
    check('kotlin:一个字节都没下', !existsSync(join(gateDir, 'lsp', 'kotlin', 'bin')), join(gateDir, 'lsp', 'kotlin', 'bin'))
    if (trouble) {
      // ⚠️ 三件一起断言才有分辨力:指着**哪个**目录(他才改得动)、"比 PATH 优先"
      //    (解释了为什么他 `java -version` 好好的却被拒)、该敲的那条命令。
      //    少任何一件,这句话就退回成"可见但不可行动"——正是本项目那条总病。
      const want = [trouble.detail ?? 'JAVA_HOME', '比 PATH 优先', 'unset JAVA_HOME']
      check(
        'kotlin:说的是「JAVA_HOME 指错了」,不是「没有 Java」',
        want.every((w) => err.includes(w)) && !err.includes('没有 Java'),
        `缺:${want.filter((w) => !err.includes(w)).join(' / ') || '(都在)'}`
      )
    }
    await rm(gateDir, { recursive: true, force: true })
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'lsp-acc-kt-'))
  const notes: string[] = []
  const t0 = Date.now()
  const res = await installServer(spec, {
    userDataDir: dir,
    onProgress: (p) => {
      if (p.note) notes.push(p.note)
      console.log(`     [${p.phase}] ${p.note ?? ''}`)
    }
  })
  note('kotlin 安装耗时(秒)', ((Date.now() - t0) / 1000).toFixed(1))
  note('kotlin 安装结果', res)
  // ── 2026-10-24 新增:重试 / 续传留下的痕迹 ──────────────────────────────────
  //
  // 10-23 那趟是下到 20/83.2MB、780 秒、`下载失败:terminated`。这几行记的是
  // **这一趟有没有真的用上新机制**:断了几次、有没有从断点接着下。
  // ⚠️ 这不是 pass/fail —— 网好的时候一次就下完了,那样一次重试都不该有。
  //    把它写成断言的话,"网这次很好"会被报成"机制没生效"。所以只记读数。
  note('kotlin 重试了几次', notes.filter((n) => n.includes('秒后重试')).length)
  note('kotlin 用上断点续传了吗', notes.some((n) => n.includes('从断点接着下')))
  note('kotlin 对面认不认续传', notes.some((n) => n.includes('不认断点续传')) ? '不认(整包重下)' : '没遇到')
  // 失败时把最后几句原话留下来 —— `terminated` 那种内部词有没有被翻译掉,看这里。
  if (!res.ok) note('kotlin 失败前最后 5 句', notes.slice(-5))
  // ⚠️ `ok` 和 `resolvedPath` 在类型上是**各自独立**的两格(`LspInstallOutcome` 里
  //    后者是 optional),所以 `ok` narrow 不出路径来。这不是类型标注写松了:
  //    `resolvedPath` 的语义是"装完之后**重新走一遍发现链**解出来的",
  //    「ok 但解不出来」是一种真实可能的终局,而它恰好是最该被看见的那种 ——
  //    下面两处都把它当成**没装成**处理,不许静默跳过握手。
  const got = res.ok ? res.resolvedPath : undefined
  check('kotlin 装完了', !!got, got ?? (res.ok ? 'ok 但没给 resolvedPath' : String(res.error)))

  // A4:⭐ 真握手。
  if (got) {
    const who = await handshake(got, [], 120_000)
    note('kotlin 握手', who ?? '(没收到 result)')
    check('kotlin 真起来了', !!who, who ?? '起不来')
    // A5:⭐⭐ 真跳一次 —— 这一条才是 P5-d 的收口。
    if (who) await kotlinJump(dir)
  }
  await rm(dir, { recursive: true, force: true })
}

/**
 * A5:在一个**现造的**最小 Kotlin 工程里走产品那条路真跳一次。
 *
 * ⚠️ 为什么现造而不是找个现成的 .kt:这台 mac 上没有 Kotlin 项目。找不到就跳过的话,
 *    "没验"会被记成"验过了没问题" —— 而 P5-d 整期打的就是这种长得像成功的失败。
 *
 * ⚠️ 为什么跳**同一个文件里**的符号:kotlin-language-server 的跨文件解析要先把 classpath
 *    解出来(gradle/maven),而这个临时工程两样都没有。同文件跳转不需要 classpath,
 *    它验的恰好是这一期欠的那一格:条目匹配 → findRoot → resolveCommand → 池子 → 折算路径。
 *    跨文件那一格由 C3 节的 Swift 验(那边有真工程、真编译数据库)。
 */
async function kotlinJump(userDataDir: string): Promise<void> {
  const proj = await mkdtemp(join(tmpdir(), 'lsp-acc-kt-proj-'))
  const pool = new LspPool()
  try {
    // `.git` 是 kotlin 条目 rootMarkers 的最后一条(前面四条是 gradle/maven 的构建文件)。
    // 真 `git init` 而不是 mkdir 一个空 `.git`:后者对 findRoot 够用,但要是 server 哪天
    // 自己去读 git 配置,一个畸形的 `.git` 会以一种和"跳不动"分不开的方式失败。
    await new Promise<void>((r) => spawn('git', ['init', '-q'], { cwd: proj, stdio: 'ignore' }).on('close', () => r()))
    // 行号由**构造**决定,不写死 —— 下面断言要的就是这个 `defLine`。
    const src = ['package probe', '', 'fun greet(name: String): String = "hi " + name', '', 'fun main() {', '    println(greet("selena"))', '}', '']
    const defLine = src.indexOf('fun greet(name: String): String = "hi " + name') + 1
    const abs = join(proj, 'Probe.kt')
    await writeFile(abs, src.join('\n'), 'utf-8')

    // 第 1 次出现是定义本身(nth=0),第 2 次(nth=1)才是 main 里那处调用 —— 要从调用处跳。
    const at = await siteOf(abs, 'greet', 1)
    if (!at) {
      check('kotlin 跳转:找得到调用处', false, '源码里没有第二处 greet')
      return
    }
    note('kotlin 跳转:从哪儿跳', `Probe.kt ${at.line}:${at.column} → 期望落在第 ${defLine} 行`)
    const r = await jump({ root: proj, abs, ...at, userDataDir, pool, extraIds: ['kotlin'] })
    if (!r.res) {
      check('kotlin 跳转:条目认领了 .kt', false, r.why)
      return
    }
    note('kotlin 跳转:问了谁', r.res.asked)
    note('kotlin 跳转:第几次答上来', r.attempt)
    note('kotlin 跳转:结果', r.res.locations)
    note('kotlin 跳转:problems', r.res.problems)
    // ⚠️ 不是"有结果就算过"。回一条指着**错误行**的结果比空结果更坏 —— 它会把人带走,
    //    而且屏幕上看起来一切正常。所以断言钉的是落点。
    check(
      `kotlin 真跳到了定义(Probe.kt 第 ${defLine} 行)`,
      landsOn(r.res, 'Probe.kt', defLine),
      JSON.stringify(r.res.locations)
    )
  } finally {
    await pool.disposeAll()
    await rm(proj, { recursive: true, force: true })
  }
}

async function sectionB(ctx: Probed): Promise<void> {
  console.log('\n【B】P5-c:toolchain 档 —— 这台机器上验得了的那几条')
  const plat = thisPlatform()
  // dotnet 不在这台机器上 ⇒ 那两条必须判成不可装。这是个**正面读数**,不是跳过。
  for (const id of ['csharp', 'fsharp']) {
    check(
      `${id}(dotnet 档)在没有 dotnet 的机器上不可装`,
      !isInstallable(known(id), plat, ctx.toolchains, {}),
      `toolchains=${JSON.stringify(ctx.toolchains)}`
    )
  }

  // 真装:python3 那一档(cmake)和 gem 那一档(ruby)。cargo 档在 nix 被否之后没有条目了。
  for (const id of ['cmake', 'ruby']) {
    const spec = known(id)
    const tool = spec.install?.kind === 'toolchain' ? spec.install.tool : '?'
    if (!ctx.toolchains.includes(tool as LspToolchain)) {
      note(`${id} 跳过`, `这台机器上没有 ${tool}`)
      continue
    }
    const ok = isInstallable(spec, plat, ctx.toolchains, ctx.runtimes)
    note(`${id} isInstallable`, ok)

    const dir = await mkdtemp(join(tmpdir(), `lsp-acc-${id}-`))
    const notes: string[] = []
    const t0 = Date.now()
    const res = await installServer(spec, {
      userDataDir: dir,
      onProgress: (p) => {
        if (p.note) notes.push(p.note)
        console.log(`     [${id}/${p.phase}] ${p.note ?? ''}`)
      }
    })
    const secs = (Date.now() - t0) / 1000
    note(`${id} 安装耗时(秒)`, secs.toFixed(1))
    note(`${id} 安装结果`, res)

    if (!ok) {
      // ── 2026-10-24 新增:闸说不能装的时候,**真跑一次看它拦不拦得住** ────────────
      //
      // ⚠️ 这不是绕过产品逻辑,恰恰相反:要验的就是「界面不画按钮」之外**主进程自己
      //    那一道**。ruby 这条 10-23 的读数是**等了 470.1 秒**才被 RubyGems 拒掉;
      //    修完之后这一趟的全部意义就是那个秒数变成个位数。
      check(`${id}:闸说不能装,真跑也被拦住`, !res.ok, res.ok ? '居然装成功了' : String(res.error))
      check(
        `${id}:拦下来是秒级的,不是分钟级`,
        secs < 15,
        `${secs.toFixed(1)} 秒(10-23 那趟是 470.1 秒)`
      )
      const err = res.ok ? '' : String(res.error)
      const need = spec.install?.kind === 'toolchain' ? spec.install.needsRuntime : undefined
      if (need) {
        const have = ctx.runtimes[need.runtime] ?? ''
        check(
          `${id}:两个版本号都在错误里(他才判断得出我们有没有读错他的机器)`,
          err.includes(have) && err.includes(need.min),
          `要 ${need.min}+ / 这台是 ${have} → ${err}`
        )
      }
      // ⚠️ 没有真装成,就**不该**留下任何能被发现链接上的东西。
      check(`${id}:被拦下时不留半成品`, !existsSync(join(dir, 'lsp', id, 'bin')), join(dir, 'lsp', id, 'bin'))
      await rm(dir, { recursive: true, force: true })
      continue
    }

    // 同上面 kotlin 那一处:「ok 但没解出路径」算**没装成**,不许静默跳过握手。
    const got = res.ok ? res.resolvedPath : undefined
    check(`${id} 装完了`, !!got, got ?? (res.ok ? 'ok 但没给 resolvedPath' : String(res.error)))
    // ⚠️ cmake 这条 10-23 就是在这儿倒的:装得干干净净 7.5 秒,一起 `ImportError`
    //    (上游 `pygls>=1.1.1` 漏了上界,pip 解到 2.x)。修法是条目加 `extraPkgs`,
    //    所以这一趟要**同时**核两件事:命令行里真的带了那个约束 + 它真的起得来。
    const pin = spec.install?.kind === 'toolchain' ? (spec.install.extraPkgs ?? []) : []
    if (pin.length) {
      check(
        `${id}:依赖约束真的进了命令行(${pin.join(' ')})`,
        pin.every((x) => notes.some((n) => n.includes(x))),
        notes.filter((n) => n.includes('install')).join(' | ')
      )
    }
    if (got) {
      const who = await handshake(got, [], 90_000)
      note(`${id} 握手`, who ?? '(没收到 result)')
      check(`${id} 真起来了`, !!who, who ?? '起不来')
    }
    await rm(dir, { recursive: true, force: true })
  }
}

/** 跑一条命令,回退出码和合并的输出。不抛 —— 失败也是读数。 */
function sh(cmd: string, args: string[], cwd: string, timeoutMs = 300_000): Promise<{ code: number | null; out: string }> {
  return new Promise((res) => {
    const c = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const t = setTimeout(() => {
      out += `\n(超时 ${timeoutMs}ms,杀掉)`
      c.kill('SIGKILL')
    }, timeoutMs)
    c.stdout.on('data', (b: Buffer) => (out += b))
    c.stderr.on('data', (b: Buffer) => (out += b))
    c.on('error', (e) => {
      clearTimeout(t)
      res({ code: null, out: out + String(e) })
    })
    c.on('close', (code) => {
      clearTimeout(t)
      res({ code, out })
    })
  })
}

async function sectionC(): Promise<void> {
  console.log('\n【C】P1-b:Swift / sourcekit-lsp —— 两道关各修各的')
  const spec = builtinSpecs().find((s) => s.id === 'sourcekit')
  if (!spec) {
    check('内置里有 sourcekit 条目', false, 'builtinSpecs() 里没找到')
    return
  }
  // ⚠️ 这里必须先 `xcodegen generate` —— ios/ 的 .xcodeproj 不进仓,而 `project.yml`
  //    正是 P1-b 给 rootMarkers 补的那一条。不生成的话验的是"没有工程文件时的行为"。
  const ios = join(REPO, 'ios')
  note('ios/project.yml 在不在', existsSync(join(ios, 'project.yml')))
  // ⚠️ **已经有就不重新生成。** 重新 generate 会让既有的 DerivedData 作废
  //,而 C3 的跨文件跳转恰恰要吃那份索引 ——
  //    顺手 generate 一下会把"索引被我自己清掉了"伪装成"跨文件跳不动"。
  if (!existsSync(join(ios, 'Selena.xcodeproj'))) {
    const g = await sh('xcodegen', ['generate'], ios)
    note('xcodegen generate', `code=${g.code} ${g.out.trim().slice(-200)}`)
  }
  note('ios/*.xcodeproj 在不在', existsSync(join(ios, 'Selena.xcodeproj')))

  const f = join(ios, 'Selena', 'Model', 'ChatLines.swift')
  const root = await findRoot(spec, f, REPO)
  note('findRoot(ChatLines.swift)', root)
  check('认出了 ios/ 是工程根', root === ios, `${root}`)
  if (!root) return

  // ── C2:⭐ `xcode-build-server config` 让 `no-compile-db` 真的消失 ────────────────
  //
  // 2026-10-24 之前这一节只能断言「`no-compile-db` **还在**」—— 那个命令不在这台机器上。
  // 用户当天显式破例授权装它(见方案 §4 的破例记录),这一条从此是个**两头都要验**的事:
  //   · 跑之前必须**有** `no-compile-db`(对照组)
  //   · 跑之后必须**没有**
  // 少了对照组的话,"一直都没有 problem"(比如判据本身写错了,恒回 null)也会绿。
  const bsj = join(ios, 'buildServer.json')
  if (existsSync(bsj)) {
    // 上一趟留下的。删掉是为了把对照组拿回来 —— 它是产物、已进 .gitignore,删掉只是
    // 回到跑之前的状态。不删的话这个脚本第二次跑起来就没有"之前"了。
    await rm(bsj)
    note('C2:删掉上一趟留下的 buildServer.json', bsj)
  }
  const before = missingCompileDb(spec, root)
  note('C2:config 之前的 compileDb 判定', before ? before.kind : '(有编译数据库)')
  check('C2 对照组:没有编译数据库时说得出来', before?.kind === 'no-compile-db', String(before?.kind))

  const cfg = await sh('xcode-build-server', ['config', '-scheme', 'Selena', '-project', 'Selena.xcodeproj'], ios)
  note('C2:xcode-build-server config', `code=${cfg.code} ${cfg.out.trim().slice(-300)}`)
  // ⚠️ **退出码不是判据** —— 2026-10-24 第一趟我拿 `cfg.code === 0` 当断言,红了,
  //    而那是条**假红**:它已经打印完 `updated buildServer.json`,文件也真在,只是接着
  //    还挂在一条慢的 `xcodebuild -showBuildSettings` 上,被 `sh()` 的 300s 定时器杀掉,
  //    `code` 于是是 `null`(被信号杀的进程没有退出码)。
  //    拔高超时只是把同一个赌注押得更久 —— 真正该问的是**它要我们拿的那样东西有没有**。
  //    所以判据换成下面两条:文件写出来了 + `no-compile-db` 消失了。
  check('C2:buildServer.json 真写出来了', existsSync(bsj), `code=${cfg.code} ${bsj}`)
  const after = missingCompileDb(spec, root)
  note('C2:config 之后的 compileDb 判定', after ? after.kind : '(有编译数据库)')
  // ⭐ 这一条就是 P1-b 整期欠的那个收口。
  check('C2:config 之后 no-compile-db 消失了', after === null, String(after?.kind))

  // sourcekit-lsp 真起一次。⚠️ **走产品自己的发现链** `resolveCommand`,不是自己
  //    `xcrun --find` —— 自己找的话验的是"这台机器上有没有",而真正要验的是
  //    "我们那条链能不能找到它"。Xcode 里那份不在默认 PATH 上,这两件事会分开坏。
  const found = await resolveCommand(spec, { userDataDir: await mkdtemp(join(tmpdir(), 'lsp-acc-sk-')), root: REPO })
  note('sourcekit 发现链', found)
  check('发现链找得到 sourcekit-lsp', !!found, JSON.stringify(found))
  if (!found) return
  const argv = found.argv
  const who = await handshake(argv[0], argv.slice(1), 90_000)
  note('sourcekit 握手', who ?? '(没收到 result)')
  check('sourcekit-lsp 真起来了', !!who, who ?? '起不来')
  if (!who) return

  await swiftJump(ios)
}

/**
 * C3:⭐⭐ 在**真工程**里真跳两次 —— 同文件一次、跨文件一次。
 *
 * ⚠️ 两次是**一组对照**,不是"多验一个点":
 *   · 同文件跳得动、跨文件跳不动 ⇒ sourcekit-lsp 活着、在解析、但**没有另一个文件的索引**
 *     (`buildServer.json` 指着的 DerivedData 里还没有东西 —— 这个工程从没在这台机器上 build 过);
 *   · 两次都跳不动 ⇒ 是我们这条链坏了,和索引无关。
 *   没有这组对照的话,上面两种完全不同的失效在读数上一模一样(都是"跳转回空"),
 *   而我会把第一种报成"Swift 跳转不可用"—— 那是假的。
 */
async function swiftJump(ios: string): Promise<void> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'lsp-acc-sk-jump-'))
  const pool = new LspPool()
  const defFile = join(ios, 'Selena', 'Model', 'ChatLines.swift')
  const useFile = join(ios, 'Selena', 'UI', 'Chat', 'ChatCell.swift')
  try {
    // 定义在哪一行:现找,不写死(理由同 siteOf 的注释)。
    const def = await siteOf(defFile, 'func jsNum(')
    if (!def) {
      check('C3:找得到 jsNum 的定义', false, `${defFile} 里没有 func jsNum(`)
      return
    }
    note('C3:jsNum 的定义在', `ChatLines.swift 第 ${def.line} 行`)

    // ① 同文件:ChatLines.swift 自己也调 jsNum。第 0 次出现是 `func jsNum(` 那一行里的,
    //    所以要从第 1 次调用处起算 —— 用 `jsNum(n)` 这种带实参的形态去找最稳。
    const same = await siteOf(defFile, 'jsNum(n)')
    if (same) {
      note('C3①:同文件从哪儿跳', `ChatLines.swift ${same.line}:${same.column}`)
      const r = await jump({ root: ios, abs: defFile, ...same, userDataDir, pool })
      if (r.res) {
        note('C3①:同文件结果', r.res.locations)
        note('C3①:同文件 problems', r.res.problems)
        note('C3①:第几次答上来', r.attempt)
        check(
          `C3①:同文件真跳到了定义(第 ${def.line} 行)`,
          landsOn(r.res, 'ChatLines.swift', def.line),
          JSON.stringify(r.res.locations)
        )
      } else {
        check('C3①:条目认领了 .swift', false, r.why)
      }
    } else {
      note('C3①', '同文件里没找到 jsNum(n) —— 源码改过了,这一格跳过')
    }

    // ② 跨文件:ChatCell.swift → ChatLines.swift。**这一格才真的要吃编译数据库** ——
    //    没有 `buildServer.json` 的时候 sourcekit-lsp 压根不知道 ChatCell.swift 和
    //    ChatLines.swift 属于同一个 target。
    const cross = await siteOf(useFile, 'jsNum(a)')
    if (!cross) {
      check('C3②:找得到 ChatCell.swift 里的 jsNum 调用', false, `${useFile} 里没有 jsNum(a)`)
      return
    }
    note('C3②:跨文件从哪儿跳', `ChatCell.swift ${cross.line}:${cross.column}`)
    const r = await jump({ root: ios, abs: useFile, ...cross, userDataDir, pool })
    if (!r.res) {
      check('C3②:条目认领了 .swift', false, r.why)
      return
    }
    note('C3②:跨文件结果', r.res.locations)
    note('C3②:跨文件 problems', r.res.problems)
    note('C3②:第几次答上来', r.attempt)
    check(
      `C3②:跨文件真跳到了 ChatLines.swift 第 ${def.line} 行`,
      landsOn(r.res, 'ChatLines.swift', def.line),
      JSON.stringify(r.res.locations)
    )
  } finally {
    await pool.disposeAll()
    await rm(userDataDir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const ctx = await section0()
  await sectionA(ctx)
  await sectionB(ctx)
  await sectionC()

  await mkdir(join(REPO, '.selena-out'), { recursive: true })
  await writeFile(join(REPO, '.selena-out', 'lsp-host-acceptance.json'), JSON.stringify(out, null, 2))
  console.log(`\n${fails.length ? `❌ ${fails.length} 条没过:\n  - ${fails.join('\n  - ')}` : '✅ 全过'}`)
  process.exit(fails.length ? 1 : 0)
}

void main()
