// ─────────────────────────────────────────────────────────────────────────────
// 设置 → 语言服务。方案 设计文档 §9 + §11。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一页要回答的是用户按了 ⌥. 却没跳过去时的那个问题:**到底卡在哪一档**。
// §11 那张表在编辑器里是一句回显,在这儿是一张能逐行对照的表。
//
// ## 三档开关是**三个**开关,不是一个
//
//   ① 全局       —— 这台机器跑不跑语言服务(落盘在 userData/lsp/settings.json)
//   ② 这个项目   —— 项目级总闸(projects.json)
//   ③ 项目×server —— 每个 server 在这个项目上的表态(projects.json)
//
// ⚠️ 合并任意两档都会做出一个**说不出自己在说谁**的开关。最典型的是把 ① 和 ② 合成
//    `enabled: 全局 && 项目`:用户看到它关着,点开(改的是项目那一档),界面上还是关着
//    —— 因为真正关着的是全局。他会认为这个开关坏了,而程序一个字都没说错。
//
// ## 为什么 server 那一列默认是关的
//
// §9「默认全关 + 就地开」:装了不等于要跑。一个 tsserver 几百 MB,这台机器只有 7GB
//。开它的正路是在编辑器里按 ⌥. ,当场问「这个项目要开
// TypeScript 吗」—— 那时候用户正好有一个具体的需求,能回答。这张表是给他**事后反悔**用的,
// 不是入口。

import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  LspDownloadAsk,
  LspInstallPhase,
  LspInstallProgress,
  LspInstallSpec,
  LspKnownEntry,
  LspPlatform,
  LspRuntime,
  LspRuntimeTrouble,
  LspRuntimeNeed,
  LspServerStatus,
  LspStatus,
  LspToolchain
} from '../../shared/lsp'
import { LSP_RUNTIME_LABEL, runtimeTroubleFix, runtimeTroubleLine } from '../../shared/lsp'
import { fmtBytes } from '../../shared/fs'
import { fieldId } from './settings-shared'
import { explainProblem } from './editor/code-nav'

/** 在哪一档找到的(§3.3 的四档发现链)→ 人话。「装了但用的不是那个」只能靠这个查出来。 */
const FROM_LABEL: Record<string, string> = {
  managed: 'Selena 装的',
  project: '项目里的',
  global: '系统里的',
  platform: '平台工具链'
}

/**
 * 「这一条要怎么装」—— **只说装法,不说此刻装没装**。
 *
 * 和 {@link installWord} 分开,是因为挑拣单子(「添加语言」那个单子)要的正是这半句:
 * 那张单子上的条目**还没进条目表**,压根没有"装没装"这个事实可说 —— 用户在那儿要
 * 判断的是「加了它之后我得干什么」。
 */
/**
 * **目标机器**是哪一档下载产物。三态,见 `LspStatus.targetPlatform`:
 * 枚举值 = 认出来了;`null` = 认出来了但我们不支持;`undefined` = **没问出来**。
 *
 * ⚠️ 后两者在界面上是两句不同的话。混成一句的话,「那台 VM 没开机」会被说成
 *    「那台机器永远装不了」—— 用户据此去换机器,而他只要把 VM 启动就行。
 */
export type TargetPlatform = LspPlatform | null | undefined

/** 自己装那条路的尾巴。有 `hint` 就接上去 —— 那是他手上仅剩的办法,吞掉等于把人堵死。 */
function orSelf(hint: string | undefined): string {
  return hint ? ` —— 自己装:${hint}` : ''
}

/**
 * 工具链**不在**那台机器上时,这一行说哪句话。
 *
 * ⚠️ python3 那一句**不能写成「这台机器上没有 python3」** —— 那在最常见的那种机器上
 *    是一句**假话**。2026-10-23 实测本沙箱:`python3` 在 PATH 里、`import venv` 也通,
 *    但 `import ensurepip` 没有,于是 `python3 -m venv` 直接失败。Debian/Ubuntu 把
 *    这部分拆成了 `python3-venv` 包、默认不装,而 Debian 系正是节点/VM 最常见的 OS。
 *
 *    主进程那边的探测(`probeToolchains`)为此专门多跑一次 import,所以 `python3` 不在
 *    列表里有**两个**可能的缘由,而探测本身区分不了。这句话因此把两个都说出来 ——
 *    按一个猜的说,另一半用户会照着一条修不好他机器的路去折腾。
 */
const TOOL_MISSING: Record<LspToolchain, string> = {
  cargo: '这台机器上没有 cargo',
  dotnet: '这台机器上没有 dotnet',
  gem: '这台机器上没有 gem(Ruby)',
  python3:
    '这台机器上的 python3 用不了:要么没装,要么装了但缺 venv/ensurepip' +
    '(Debian/Ubuntu 上是 `apt install python3-venv`)'
}

/**
 * A′ 档缺运行时时那句话的开头。和 {@link TOOL_MISSING} 分开是因为**缺的性质不一样**:
 * 缺工具链 = 装不了;缺运行时 = **装得了,但装完是个哑巴**(整段在 `LspRuntimeNeed`)。
 */

/**
 * 运行时这一关的结论。**两态纪律在这里有三种"不过"**,措辞各不一样:
 *
 * - `unknown` —— **没问出来 ≠ 没有**。该让他去修的是那台节点,不是这门语言。
 * - `missing` —— 那台机器上压根没有。
 * - `old`     —— 有,但版本不够。⚠️ 这一支最不能丢:它是唯一一种"用户看着自己明明
 *   装了却被拒"的情形,不把两个版本号都摆出来他只会觉得我们在瞎说。
 * - `broken`  —— **有,但按启动脚本的口径跑不到**(`JAVA_HOME` 指着一个空壳)。
 *   2026-10-24 宿主实测出来的第四种(§16.12 ④)。它排在 `missing` 前面:两者在
 *   `runtimes` 里长得一模一样(都是没有那一格),要说的话却完全相反 —— 一个是
 *   「去装一个 Java」,另一个是「你的 Java 好好的,是 JAVA_HOME 指错了」。
 *
 * ⚠️ 2026-10-24 抽出来之前,这套判断**只长在 `download` 那一支里**。结果是
 * `toolchain` 档的 ruby 那条在 macOS 上(系统 ruby 2.6)按钮照画,他点下去 `gem`
 * 把历史版本从新到旧挨个试,**470 秒之后**才失败(§16.11 ⑤)。两档缺的是同一件事,
 * 只是后果不同形状 —— 所以判断共用这一份,**措辞由各档自己写**(见 `howToInstall`)。
 */
export type RuntimeVerdict =
  | { kind: 'ok'; need?: LspRuntimeNeed; have?: string }
  | { kind: 'unknown'; need: LspRuntimeNeed }
  | { kind: 'missing'; need: LspRuntimeNeed }
  | { kind: 'old'; need: LspRuntimeNeed; have: string }
  | { kind: 'broken'; need: LspRuntimeNeed; trouble: LspRuntimeTrouble }

export function runtimeVerdict(
  need: LspRuntimeNeed | undefined,
  runtimes?: Partial<Record<LspRuntime, string>>,
  problems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
): RuntimeVerdict {
  if (!need) return { kind: 'ok' }
  if (runtimes === undefined) return { kind: 'unknown', need }
  const have = runtimes[need.runtime]
  // ⚠️ 顺序:`broken` 在 `missing` 之前。整段理由在上面的类型注释里 —— 反了的话
  //    第二句永远说不出口,因为坏掉的那台在 `runtimes` 里也是"没有那一格"。
  const trouble = problems?.[need.runtime]
  if (trouble) return { kind: 'broken', need, trouble }
  if (!have) return { kind: 'missing', need }
  if (!versionAtLeast(have, need.min)) return { kind: 'old', need, have }
  return { kind: 'ok', need, have }
}

export function howToInstall(
  i: LspInstallSpec | undefined,
  platform: TargetPlatform,
  /** 目标机器上有哪几个工具链。两态,见 `LspStatus.targetToolchains`(`undefined` = 没问出来)。 */
  toolchains?: LspToolchain[],
  /** 目标机器上有哪几个运行时、什么版本。两态,见 `LspStatus.targetRuntimes`。 */
  runtimes?: Partial<Record<LspRuntime, string>>,
  /** 哪几门运行时探出了确切的坏消息。见 `LspStatus.targetRuntimeProblems`。 */
  problems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
): string {
  if (!i) return '这条条目没写怎么装 —— 要自己把可执行文件放进 PATH'
  if (i.kind === 'system') return i.hint
  if (i.kind === 'npm') {
    const all = [`${i.pkg}${i.version ? `@${i.version}` : ''}`, ...(i.extraPkgs ?? [])]
    return `Selena 可以装:npm 包 ${all.join(' + ')}`
  }
  // ── toolchain 档(§16.2 的 B 档)。**前提是那台机器上有那个包管理器** ───────────
  //
  // ⚠️ 三句话对应三件不同的事,和 download 档那三句是同一套结构 —— 但**缺的东西不一样**:
  //    download 缺的是上游产物(用户无能为力,只能换机器);这一档缺的是他自己装得上的
  //    一个工具链。所以这句必须说成「这台机器上没有 cargo」+ 怎么装,**不是**「装不了」。
  //    说成「装不了」的后果是他以为 Selena 不支持 Rust,而他只要 `brew install rust`。
  if (i.kind === 'toolchain') {
    if (toolchains === undefined) {
      // 同 download 那一支:没问出来 ≠ 没有。该让他去修的是那台节点,不是这门语言。
      return `Selena 可以用 ${i.tool} 装,但还没问出目标机器上有没有 ${i.tool}(那台节点连不上、或者它上面的节点程序太旧)${orSelf(i.hint)}`
    }
    if (!toolchains.includes(i.tool)) return `${TOOL_MISSING[i.tool]}${orSelf(i.hint)}`
    // ── 工具链在了,还要问它**够不够新**(§16.11 ⑤)───────────────────────────
    //
    // ⚠️ 这四句和下面 download 那四句**判断同一件事、说的却不是同一句话**,因为后果
    //    不一样:download 档缺运行时是「下完了起不来」(哑巴),这一档是「`gem`/`pip`
    //    会从新到旧挨个试,几分钟之后告诉你不行」(响,但那几分钟是白等的)。
    //    合并成一句的话,两种里总有一种被说错 —— 而说错的那一种正好是他在屏幕前等着的。
    const tv = runtimeVerdict(i.needsRuntime, runtimes, problems)
    if (tv.kind !== 'ok') {
      const label = LSP_RUNTIME_LABEL[tv.need.runtime]
      if (tv.kind === 'broken') {
        return `这台机器上有 ${i.tool},但${runtimeTroubleLine(tv.need.runtime, tv.trouble)} —— 这条要 ${label} ${tv.need.min}+,${i.tool} 装下去也跑不到它。${runtimeTroubleFix(tv.need.runtime)}`
      }
      if (tv.kind === 'unknown') {
        return `Selena 可以用 ${i.tool} 装,但还没问出目标机器上的 ${label} 是什么版本(那台节点连不上、或者它上面的节点程序太旧)${orSelf(tv.need.hint)}`
      }
      if (tv.kind === 'missing') {
        return `这台机器上有 ${i.tool},但没有 ${label} —— 这条要 ${label} ${tv.need.min}+,装到一半会失败${orSelf(tv.need.hint)}`
      }
      return `这台机器上的 ${label} 是 ${tv.have},这条要 ${tv.need.min}+ —— ${i.tool} 会把旧版本挨个试一遍,几分钟之后才失败${orSelf(tv.need.hint)}`
    }
    const pkgs = [i.pkg, ...(i.extraPkgs ?? [])].join(' + ')
    const needWord = tv.need ? `(要 ${LSP_RUNTIME_LABEL[tv.need.runtime]} ${tv.need.min}+,这台机器上是 ${tv.have})` : ''
    return `Selena 可以装:${i.tool} 包 ${pkgs}${needWord}(装进 Selena 自己的目录,不碰你的全局环境)`
  }
  // ── download 档(§16.3)。**产物是按机器分的**,所以这句话也得按机器说。 ──
  if (platform === undefined) {
    // 没问出来 ≠ 没有产物。该让他去修的是那台节点,不是这条语言。
    return `Selena 可以下载安装,但还没问出目标机器是什么平台(那台节点连不上、或者它上面的节点程序太旧)${orSelf(i.hint)}`
  }
  if (platform === null) return `这台机器不在下载档支持的四种里${orSelf(i.hint)}`
  const asset = i.assets[platform]
  // ⚠️ 缺产物要说成「上游不出这个构建」,**不是**「装不了」。前者点明了换台机器就行
  //    (clangd 有 linux-x64、没有 linux-arm64),后者会让他以为这条语言在 Selena 里没支持。
  if (!asset) return `上游不出 ${platform} 的构建${orSelf(i.hint)}`
  // ── A′ 档(§16.2):产物有了,但**下完还得有那门语言的运行时**(P5-d)───────────
  //
  // ⚠️ 这四句是这个文件里最该说清楚的四句。缺运行时和上面任何一种"装不了"都不同 ——
  //    下载**会成功**,文件**会落盘**,设置页**会**写「Selena 装的 · <路径>」,然后
  //    server 起不来。所以话不能说成「装不了」,得说成「装了也起不来」。
  const dv = runtimeVerdict(i.needsRuntime, runtimes, problems)
  if (dv.kind !== 'ok') {
    const label = LSP_RUNTIME_LABEL[dv.need.runtime]
    // ⚠️ 这一句说的是**"你装的那个 Java 没问题,是 JAVA_HOME 指错了"**。它和下面
    //    那句「这台机器上没有 Java」在数据上来自同一种形状(`runtimes` 里没有那一格),
    //    但给的下一步完全不同 —— 说错的话他会去装一个他已经装着的 JDK。
    if (dv.kind === 'broken') {
      return `这台机器上的${runtimeTroubleLine(dv.need.runtime, dv.trouble)} —— 这条是纯 ${label} 的,装了也起不来。${runtimeTroubleFix(dv.need.runtime)}`
    }
    if (dv.kind === 'unknown') {
      // 同上面两支:没问出来 ≠ 没有。该修的是那台节点。
      return `Selena 可以下载安装,但还没问出目标机器上有没有 ${label}(那台节点连不上、或者它上面的节点程序太旧)${orSelf(dv.need.hint)}`
    }
    if (dv.kind === 'missing') {
      return `这台机器上没有 ${label} —— 这条是纯 ${label} 的,包里不带运行时,装了也起不来${orSelf(dv.need.hint)}`
    }
    // ⚠️ 这一句**最不能丢**:它是唯一一种"用户看着自己明明装了 java 却被拒"的情形。
    //    不把两个版本号都摆出来的话,他只会觉得我们在瞎说。
    return `这台机器上的 ${label} 是 ${dv.have},这条要 ${dv.need.min}+ —— 装了也起不来${orSelf(dv.need.hint)}`
  }
  if (dv.need) {
    return `Selena 可以下载安装:${asset.url}(要 ${LSP_RUNTIME_LABEL[dv.need.runtime]} ${dv.need.min}+,这台机器上是 ${dv.have})`
  }
  return `Selena 可以下载安装:${asset.url}`
}

/**
 * 点分版本号比大小,`have >= min` 回 true。
 *
 * ⚠️ 和主进程 `lsp/install.ts` 的 `versionAtLeast` 是**同一套规则的两份实现** ——
 *    渲染层不能 import 主进程的模块(那边 `import` 了 `node:child_process`)。
 *    两份必须同进同出,所以两边的单测里各钉了同一组用例(`'9'` vs `'11'` 那条尤其:
 *    字符串比的话 9 > 11,而那个错的表现是装着 JDK 21 的机器被判成版本不够)。
 */
export function versionAtLeast(have: string, min: string): boolean {
  // 逐段 `/^\d+$/`:`parseInt('11-ea')` 回 11,不报错也不是 NaN(整段在主进程那一份)。
  const seg = (v: string): number[] | null => {
    const parts = v.split('.')
    if (!parts.length || parts.some((p) => !/^\d+$/.test(p))) return null
    return parts.map((p) => Number.parseInt(p, 10))
  }
  const a = seg(have)
  const b = seg(min)
  if (!a || !b) return false
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const x = a[k] ?? 0
    const y = b[k] ?? 0
    if (x !== y) return x > y
  }
  return true
}

export function installWord(
  s: LspServerStatus,
  platform: TargetPlatform,
  toolchains?: LspToolchain[],
  runtimes?: Partial<Record<LspRuntime, string>>,
  problems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
): string {
  if (s.resolvedPath) return `${FROM_LABEL[s.resolvedFrom ?? ''] ?? '找到了'} · ${s.resolvedPath}`
  if (!s.spec.install) return '没装,而且这条条目没写怎么装 —— 要自己把可执行文件放进 PATH'
  return `没装 —— ${howToInstall(s.spec.install, platform, toolchains, runtimes, problems)}`
}

/**
 * Selena 能不能替他装这一条。⚠️ 和 `installWord` 的最后两支是同一件事,一起改 ——
 * 画一个点了必然失败的按钮比不画更糟。
 */
export function canInstall(
  s: LspServerStatus,
  platform: TargetPlatform,
  toolchains?: LspToolchain[],
  runtimes?: Partial<Record<LspRuntime, string>>,
  problems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
): boolean {
  if (s.resolvedPath) return false
  const i = s.spec.install
  if (i?.kind === 'npm') return true
  // download 档要同时成立两件事:**问出了**目标机器是什么平台,而且上游真出了那个构建。
  // A′ 那几条(`needsRuntime`)还要加第三件:那台机器上的运行时够不够。三件是 and ——
  // 漏掉第三件的表现是没有 java 的机器上照样画出 kotlin 的按钮,点下去 87MB 下得
  // 好好的然后 server 起不来(整段在 `LspRuntimeNeed`)。
  if (i?.kind === 'download') {
    if (!platform || !i.assets[platform]) return false
    return runtimeVerdict(i.needsRuntime, runtimes, problems).kind === 'ok'
  }
  // toolchain 档同一条结构:**问出了**那台机器上有哪些工具链,而且其中有它要的那个。
  // `undefined`(没问出来)也是"不画按钮" —— 但那一行的字由 `howToInstall` 说成
  // 「还没问出目标机器上有没有 cargo」,不是「这台机器上没有 cargo」。
  //
  // ⚠️ 第三件 2026-10-24 补的:**工具链在不在 ≠ 它够不够新**。漏掉这件的表现不是
  //    按钮点下去立刻报错,而是**转 470 秒**再报错(macOS 系统 ruby 2.6 装 ruby-lsp,
  //    §16.11 ⑤)—— 比 download 那一档的哑巴还难受,因为他在屏幕前等着。
  if (i?.kind === 'toolchain') {
    if (!toolchains?.includes(i.tool)) return false
    return runtimeVerdict(i.needsRuntime, runtimes, problems).kind === 'ok'
  }
  return false
}

/**
 * 「已允许」那行里的日期。**要年份**:这次同意没有有效期,一年以后它还在那儿,
 * 而 `10-22` 到那时候回答不了"是哪个 10-22"。
 */
export function fmtDay(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return '(时间没记下来)'
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 那张权限卡(§4)。**在点了「安装」之后、任何字节落地之前**出现。
 *
 * ## 为什么卡上要写「不会再问第二次」
 *
 * 2026-10-22 用户在三个方案里选了 **B**:只问第一次,之后记住。那么这次点击的真实含义
 * 不是「允许下载 taplo」,而是「允许 Selena 以后下载任何一个语言服务」—— 包括此刻单子上
 * 还没有的那些,包括装进虚拟机的那些。**不把这句话印在卡上,这次点击就不是知情同意**,
 * 而是一张被用一次之后悄悄续期的票。B 比 A 省的是点击次数,不是这句话。
 *
 * ## 为什么要有「先不要」,而且它不是关闭按钮
 *
 * 一张只有「好」的卡不是在征求同意,是在通知。「先不要」按下去的结果是**什么都没发生**
 * (这一趟本来也还没开始下),用户回到那张表,那一行还写着「没装」—— 和他点安装之前
 * 一模一样。
 *
 * ## 为什么 url 要原样、整串地摆出来
 *
 * 截断成 `github.com/…/taplo` 的话,用户能核对的就只剩域名了,而版本号和产物名正是
 * 他唯一能用来判断"这是不是我以为的那个东西"的东西。宽度不够就让它换行,不许省略
 *。
 */
function DownloadConsentCard({
  ask,
  busy,
  onAllow,
  onCancel
}: {
  ask: LspDownloadAsk
  busy: boolean
  onAllow: () => void
  onCancel: () => void
}): React.JSX.Element {
  return (
    <div className="lsp__consent" role="group" aria-label="下载许可">
      <div className="lsp__consent-head">要让 Selena 下载 {ask.serverName} 吗?</div>
      <div className="settings__hint">
        这台机器上没有它。Selena 可以从上游的发布页下一份,装进自己的目录 ——
        不写 PATH、不碰你的 brew / npm / cargo 全局目录,不要也只是删掉那个目录。
      </div>

      <ul className="lsp__consent-facts">
        <li>
          <span className="lsp__consent-k">下载地址</span>
          <code className="lsp__consent-v">{ask.url}</code>
        </li>
        <li>
          <span className="lsp__consent-k">校验和</span>
          <code className="lsp__consent-v">sha256:{ask.sha256}</code>
        </li>
        <li>
          <span className="lsp__consent-k">装到</span>
          <span className="lsp__consent-v">{ask.targetName}</span>
        </li>
      </ul>
      <div className="settings__hint">对不上校验和就当场失败,不会"先装上再说"。</div>

      <div className="lsp__consent-scope">
        点「允许」之后<b>不会再问第二次</b>:以后任何一个语言服务要下载都会直接开始 ——
        包括装进虚拟机的,也包括以后才加进单子里的。想收回的话,这一页最下面有「撤销」。
      </div>

      <div className="lsp__consent-acts">
        <button type="button" className="btn" disabled={busy} onClick={onAllow}>
          允许,开始下载
        </button>
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={onCancel}>
          先不要
        </button>
      </div>
    </div>
  )
}

const PHASE_WORD: Record<LspInstallPhase, string> = {
  preparing: '准备中…',
  installing: '正在装…',
  linking: '收尾…',
  done: '装好了',
  failed: '没装上'
}

/**
 * 一条挑拣单子条目配不配得上这串搜索词。
 *
 * ⚠️ 四个来源**都要参与**:`name`('Kotlin')、`id`('clangd')、`fileMatch`('.kt')、
 *    `keywords`('c++' / 'js' / 'k8s')。只按名字过滤的话,搜「c++」的人会一无所获,
 *    然后得出「这里没有 C++」的结论 —— 而表里有 clangd,它认 `.cpp`。
 *
 * 多个词之间是**与**:敲「c 前端」该是零结果,而不是把两边的并集全倒出来。
 */
export function matchesQuery(e: LspKnownEntry, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const hay = [e.name, e.id, ...e.fileMatch, ...e.keywords].join(' ').toLowerCase()
  return terms.every((t) => hay.includes(t))
}

const STATE_WORD: Record<LspKnownEntry['state'], string> = {
  builtin: '已内置',
  added: '已加入',
  available: ''
}

/**
 * 「添加语言」—— 从一张**内置的**单子里挑,不是填一张表单。
 *
 * ⚠️ 为什么不给一个「自己填 id / 后缀 / 启动命令」的表单:那张表单的四个字段里有三个
 *    (`fileMatch` / `rootMarkers` / `command.argv`)填错了都**不报错**,表现是按 ⌥.
 *    什么都不发生。把这些概念摊到界面上,等于把一类只有读过 LSP 规范的人才填得对的
 *    配置,做成了一个人人可点的入口。单子里没有的语言仍然能加 —— 手写
 *    `userData/lsp/servers.json`,那条路一直在,而且写错了设置页会把 JSON 的原话报出来。
 */
function AddLanguage({
  onChanged,
  target,
  platform,
  toolchains,
  runtimes,
  runtimeProblems
}: {
  onChanged: (s: LspStatus) => void
  /** 加完之后那份 status 要说**哪台机器**(§16.4)。和上面那张表看的是同一台。 */
  target: string
  platform: TargetPlatform
  /** 同 `platform`:这张单子里 toolchain 档那几条要按**目标机器**有没有那个包管理器说话。 */
  toolchains?: LspToolchain[]
  /** 同上:A′ 那几条要按**目标机器**上的运行时版本说话,否则这张单子会劝人装一个哑巴。 */
  runtimes?: Partial<Record<LspRuntime, string>>
  /** 同上:`JAVA_HOME` 坏掉的那台要说"去改配置",不是"去装一个 Java"(§16.12 ④)。 */
  runtimeProblems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [list, setList] = useState<LspKnownEntry[] | null>(null)
  const [q, setQ] = useState('')
  /** 正在加/移除的那一个 id。只锁住那一行,不锁整页 —— 加一条是几毫秒的事。 */
  const [working, setWorking] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(() => {
    void window.api.lsp
      .known()
      .then(setList)
      .catch((e: unknown) => {
        // ⚠️ 不能静默退成空单子:那会被读成「一种语言都没有」。
        setList([])
        setErr(`取不到可挑的语言单子:${String(e)}`)
      })
  }, [])

  useEffect(() => {
    if (open && !list) load()
  }, [open, list, load])

  const matched = useMemo(() => (list ?? []).filter((e) => matchesQuery(e, q)), [list, q])

  const act = (id: string, how: 'add' | 'remove'): void => {
    setWorking(id)
    setErr(null)
    const p = how === 'add' ? window.api.lsp.addServer(id, target) : window.api.lsp.removeServer(id, target)
    void p
      .then((r) => {
        if (!r.ok) setErr(r.error ?? '没说原因')
        // 两件事都要做:上面那张「语言服务器」表要立刻多/少一行(这就是用户点这一下
        // 想看到的),而这张单子里那一条的 state 也变了(「添加」要变成「已加入」)。
        onChanged(r.status)
        load()
      })
      .catch((e: unknown) => setErr(String(e)))
      .finally(() => setWorking(null))
  }

  return (
    <div className="settings__field" id={fieldId('lsp-add')}>
      <span className="settings__label">添加语言</span>
      <span className="settings__hint">
        上面那张表默认只有常用的几种。这儿是一张内置的单子,挑一条加进去就行 ——
        加完它会出现在上面,能装的点「安装」,要自己装的会给你那条命令。
      </span>

      <button type="button" className="btn btn--ghost" onClick={() => setOpen((v) => !v)}>
        {open ? '收起' : '添加语言…'}
      </button>

      {open && (
        <>
          <input
            type="search"
            className="settings__input"
            placeholder="搜语言名、后缀或别名 —— c++、.kt、k8s 都行"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="搜索语言"
          />

          {!list && <div className="mcp__empty empty-state">读取中…</div>}

          {list && (
            <div className="settings__hint">
              共 {list.length} 种{q ? ` · 匹配 ${matched.length} 种` : ''}
            </div>
          )}

          {list && matched.length === 0 && (
            // ⚠️ 这句**必须给出退路**。只说"没有匹配的"的话,用户的结论是"Selena 不支持
            //    这个语言",而真相是这张单子装不下所有语言,手写配置那条路一直都在。
            <div className="mcp__empty empty-state">
              没有匹配的。单子里没有的语言也能加 —— 在 <code>userData/lsp/servers.json</code> 里手写一条
              (写坏了上面会把 JSON 的原话报出来)。
            </div>
          )}

          <ul className="audit__list">
            {matched.map((e) => (
              <li key={e.id}>
                <span>
                  {e.name}
                  <span className="settings__hint"> {e.fileMatch.join(' ')}</span>
                  {STATE_WORD[e.state] && <span className="settings__hint"> · {STATE_WORD[e.state]}</span>}
                </span>
                <div className="settings__hint">
                  {howToInstall(e.install, platform, toolchains, runtimes, runtimeProblems)}{' '}
                  {/* 三种 state 是三句不同的话,不是"按钮能不能点":内置的那几条**没有**
                      加/移除的概念(它们一直在表里),给个灰按钮只会让人去猜为什么点不动。 */}
                  {e.state === 'available' && (
                    <button
                      type="button"
                      className="btn btn--ghost"
                      disabled={working === e.id}
                      onClick={() => act(e.id, 'add')}
                    >
                      {working === e.id ? '加入中…' : '添加'}
                    </button>
                  )}
                  {e.state === 'added' && (
                    <button
                      type="button"
                      className="btn btn--ghost"
                      disabled={working === e.id}
                      onClick={() => act(e.id, 'remove')}
                    >
                      {working === e.id ? '移除中…' : '移除'}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>

          {err && <div className="settings__hint">⚠️ {err}</div>}
        </>
      )}
    </div>
  )
}

export function LspSettings(): React.JSX.Element {
  const [st, setSt] = useState<LspStatus | null>(null)
  /**
   * 用户挑的目标机器(§16.4)。**初值是 undefined,不是"本机"** —— undefined 的意思是
   * 「还没表过态,跟着项目走」,而主进程那头正是这么解释缺席的。一上来就填成本机的话,
   * 远程项目的用户打开设置页看到的是本机那张表,而他什么都没点过。
   */
  const [machine, setMachine] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  /** 正在装的那一个(serverId → 最近一拍进度)。装完/失败都留着,那句话本身就是结果。 */
  const [progress, setProgress] = useState<Record<string, LspInstallProgress>>({})
  /** 失败的原话。⚠️ 和 `progress` 分开存:`note` 会被下一拍覆盖,而 npm 的错误要留在屏幕上。 */
  const [failed, setFailed] = useState<Record<string, string>>({})
  /**
   * 此刻摆在屏幕上的那张权限卡(§4)。null = 没有要问的。
   *
   * ⚠️ 内容**全部来自主进程那一趟回包**,不是渲染层自己从 spec 里拼的。两头各拼一次的话,
   *    卡上写着的 url 和真正要下的那个会在某次改动之后悄悄分叉 —— 而这张卡的全部意义
   *    就是"卡上写的就是将要发生的"。
   */
  const [ask, setAsk] = useState<LspDownloadAsk | null>(null)

  const refresh = useCallback(() => {
    void window.api.lsp
      .status(undefined, machine)
      .then(setSt)
      .catch(() => {})
  }, [machine])

  // ⚠️ 依赖里有 `refresh`,而 `refresh` 依赖 `machine` —— 换一台机器就重取一次。
  //    漏掉这条链的表现是:下拉框变了,下面那张表**一动不动**,而它正是这个下拉框
  //    唯一的作用。
  useEffect(refresh, [refresh])

  // ⚠️ 这条订阅是**唯一**能看到安装中间状态的路。没有它,点了安装之后屏幕上有 21 秒
  //    (慢网络上几分钟)什么都不动 —— 那和"卡死了"在用户眼里是同一件事。
  useEffect(() => window.api.lsp.onInstallProgress((p) => setProgress((m) => ({ ...m, [p.serverId]: p }))), [])

  const doInstall = (serverId: string): void => {
    setFailed((m) => {
      const { [serverId]: _drop, ...rest } = m
      return rest
    })
    setProgress((m) => ({ ...m, [serverId]: { serverId, phase: 'preparing' } }))
    setBusy(true)
    void window.api.lsp
      .install(serverId, undefined, machine)
      .then((out) => {
        // ⚠️ **先判这个,再判 `ok`。** 这一趟什么都没发生 —— 主进程在等用户点那张卡。
        //    按失败处理的话,屏幕上会出现一条红色的「没装上」,而真相是它还没开始装。
        if (out.needsConsent) {
          setAsk(out.needsConsent)
          // 那句乐观的「准备中…」要撤掉:卡摆在屏幕上、下面一行写着"准备中",
          // 读起来像是不管你点不点它都在装了。
          setProgress((m) => {
            const { [serverId]: _drop, ...rest } = m
            return rest
          })
          return
        }
        if (!out.ok) setFailed((m) => ({ ...m, [serverId]: out.error ?? '没说原因' }))
        // 不管成败都刷一次表:成功了要让「装没装」那一列从"没装"变成真实路径(那一列
        // 是**重新走一遍发现链**得出的,比这个回包更可信);失败了也要确认它确实还是没装。
        refresh()
      })
      .catch((e: unknown) => setFailed((m) => ({ ...m, [serverId]: String(e) })))
      .finally(() => setBusy(false))
  }

  /**
   * 卡上点了「允许」:先把同意落盘,**然后接着把刚才那一趟装完**。
   *
   * ⚠️ 落完盘就结束、让用户自己再点一次「安装」是不行的 —— 他刚刚按的就是安装,
   *    屏幕上什么都没发生的话,他会认为这张卡把他的操作吃掉了。
   *
   * ⚠️ `setAsk(null)` 必须在 `doInstall` **之前**:这一趟要是又回一个 `needsConsent`
   *    (落盘失败/被别的窗口撤销了),那张卡要能再次出现。先装再关卡的话,新的那张
   *    会被这句关掉,屏幕上又是什么都没发生。
   */
  const allowAndInstall = (a: LspDownloadAsk): void => {
    setBusy(true)
    void window.api.lsp
      .allowDownloads({ serverId: a.serverId, url: a.url })
      .then((c) => {
        setSt((s) => (s ? { ...s, downloadConsent: c } : s))
        setAsk(null)
        // ⚠️ 这里**没有 `finally(setBusy(false))`**:`doInstall` 自己接管 busy,
        //    放一句 finally 的话它会在安装刚起步时就把按钮全解禁(finally 比安装先跑完),
        //    于是整个下载期间「安装」都是能再点的。
        if (c) {
          doInstall(a.serverId)
          return
        }
        // c 为 null = 没记上(形状被主进程判废了)。不接着装 —— 装了也会被闸再拦一次,
        // 而那时候屏幕上会是一张又弹出来的卡,像是点击没生效。
        setFailed((m) => ({ ...m, [a.serverId]: '没能记下这次同意,再点一次安装试试' }))
        setBusy(false)
      })
      .catch((e: unknown) => {
        setFailed((m) => ({ ...m, [a.serverId]: String(e) }))
        setBusy(false)
      })
  }

  // 每次改完都把整份 status 换掉,而不是只改本地那个 boolean:改一个开关会连带
  // **收掉进程**(主进程那头 disposeAll / dispose),只改本地的话 RSS 和「运行中」
  // 那两列会停在旧读数上 —— 一个看起来像"关了但没关掉"的假象。
  const apply = (p: Promise<LspStatus>): void => {
    setBusy(true)
    void p
      .then(setSt)
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  if (!st) return <div className="settings__field mcp__empty empty-state">读取中…</div>

  // 远程项目(§12):开关**照常有用** —— server 跑在节点里,这些开关决定每趟请求带过去的
  // gates。要写在脸上的是另一件事:**下面那张表说的是哪台机器**。不标出来的话,用户会拿
  // VM 里的「装没装」去对照 mac 上的 `which gopls`,然后得出一个完全错误的结论。
  //
  // ⚠️ 2026-10-21 之前这里是"整页空操作 + 开关置灰"。那一期的限制已经没有了。
  const remote = st.remote
  const projectOff = !st.projectEnabled
  const globalOff = !st.globalEnabled
  /** 这张表说的是不是**这个项目跑的那台**。不是的话,下面每一句"装没装"都得改口径。 */
  const onProjectMachine = st.target === st.projectHarnessId
  const targetName = st.targets.find((t) => t.id === st.target)?.name ?? st.target

  return (
    <>
      <div className="settings__field" id={fieldId('lsp')}>
        <span className="settings__label">跳到定义</span>
        <span className="settings__hint">
          在代码编辑器里按 ⌥. 跳到光标底下那个符号的定义(⌘ 点一下、F12 也是同一条路);⌥, 跳回来。
          背后是真的语言服务器(tsserver / sourcekit-lsp / gopls …),每个都是一个独立进程,所以默认一个都不跑 ——
          要用的时候在编辑器里按 ⌥. ,它会当场问你这个项目要不要开。
        </span>
        <label className="mcp__flag">
          <input
            type="checkbox"
            checked={st.globalEnabled}
            disabled={busy}
            onChange={(e) => apply(window.api.lsp.setGlobalEnabled(e.target.checked, machine))}
          />
          <span>开启语言服务(关掉它:整个 Selena 都不跑,已经起来的进程立刻收掉)</span>
        </label>

        <label className="mcp__flag">
          <input
            type="checkbox"
            checked={st.projectEnabled}
            disabled={busy || globalOff}
            onChange={(e) => apply(window.api.lsp.setEnabled(e.target.checked, machine))}
          />
          <span>
            在「{st.projectName ?? '当前项目'}」里启用
            {globalOff && ' —— 总开关关着,这一档此刻不起作用'}
          </span>
        </label>

        {/* ── 目标机器(§16.4)────────────────────────────────────────────────
            「把 clangd 先装进 VM 里备着」这件事本来**没有入口** —— 不给这个选择器,
            用户得先新建一个跑在那台节点上的项目才能装。 */}
        <label className="mcp__flag" htmlFor={fieldId('lsp-target')}>
          <span>下面那张表说哪台机器</span>
        </label>
        <select
          id={fieldId('lsp-target')}
          className="settings__input"
          value={st.target}
          disabled={busy}
          onChange={(e) => setMachine(e.target.value)}
          aria-label="目标机器"
        >
          {st.targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.id === st.projectHarnessId ? '(这个项目跑在这儿)' : ''}
            </option>
          ))}
        </select>

        {/* 三句话互斥,各说各的处境。合成一句的代价见下面每一支自己的理由。 */}
        {!onProjectMachine && (
          // 最危险的一种:他正在看**另一台机器**。不说的话,他会拿这张表去解释自己
          // 项目里的跳转为什么不工作 —— 而这张表跟那件事毫无关系。
          <div className="settings__hint">
            ⚠️ 你正在看节点「{targetName}」,<b>不是</b>这个项目跑的那台。下面的「装没装 / 跑着几个 / 内存」全是那台的;
            这个项目的跳转用的仍然是它自己那台。装到这儿是为了<b>备着</b>。
          </div>
        )}
        {onProjectMachine && remote && (
          <div className="settings__hint">
            这个项目跑在节点「{targetName}」上 —— 语言服务器也起在那台机器上(代码在那儿)。
            下面「语言服务器」那张表说的是那台机器的情况:装没装、跑着几个、吃多少内存,都不是本机的。开关照常有用。
          </div>
        )}

        {/* ⚠️ 开关**不跟着这个选择器走**,这是有意的(见 lsp-ipc.ts 的 `shell`):
            「这个项目要不要用 gopls」是项目的属性,和"我现在在看哪台机器装没装"无关。
            不说出来的话,用户会以为自己刚才拨的是那台机器上的开关。 */}
        {!onProjectMachine && (
          <div className="settings__hint">
            上面两个开关和每一行的勾选框管的是**这个项目**,不随这里选的机器变。
          </div>
        )}

        {/* 「没问出来」和「那台机器上一个条目都没有」是两句完全不同的话。不说的话,
            下面那张空表会被读成后者,用户会跑去 VM 里装 server —— 而真相可能是 VM 没开机。 */}
        {st.remoteProblem && (
          <div className="settings__hint">⚠️ {explainProblem(st.remoteProblem)} —— 下面那张表是空的,不是"那边什么都没有"。</div>
        )}

        {st.configErrors.length > 0 && (
          <div className="settings__hint">
            ⚠️ 条目文件有问题,这一层的条目**整个没生效**:
            <ul>
              {st.configErrors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="settings__field" id={fieldId('lsp-servers')}>
        <span className="settings__label">语言服务器</span>
        <span className="settings__hint">
          内置条目 + 你在 <code>userData/lsp/servers.json</code> 和 <code>&lt;项目&gt;/.selena/lsp.json</code>{' '}
          里加的。后面两层覆盖前面,改完下一次按 ⌥. 就生效,不用重启。
        </span>

        {/* ⚠️ 摆在**表的上面**。摆到被点的那一行底下看着更"就地",但那张表可以很长,
            用户点的那一行完全可能在视口外 —— 卡在屏幕外弹出来,表现就是"点了没反应"。 */}
        {ask && (
          <DownloadConsentCard
            ask={ask}
            busy={busy}
            onAllow={() => allowAndInstall(ask)}
            onCancel={() => setAsk(null)}
          />
        )}

        {st.servers.length === 0 && <div className="mcp__empty empty-state">一个条目都没有。</div>}

        <ul className="audit__list">
          {st.servers.map((s) => (
            <li key={s.spec.id}>
              <label className="mcp__flag">
                <input
                  type="checkbox"
                  checked={s.enabled}
                  disabled={busy || globalOff || projectOff}
                  onChange={(e) => apply(window.api.lsp.setServerEnabled(s.spec.id, e.target.checked, machine))}
                />
                <span>
                  {s.spec.name}
                  <span className="settings__hint"> {s.spec.fileMatch.join(' ')}</span>
                </span>
              </label>
              {/* 「装没装、在哪找到的」必须显示绝对路径:同一个 server 在三档发现链里
                  可能各有一份,而「装了但用的不是你以为的那个」除了这行没别的办法看出来。 */}
              <div className="settings__hint">
                {installWord(s, st.targetPlatform, st.targetToolchains, st.targetRuntimes, st.targetRuntimeProblems)}
                {canInstall(
                  s,
                  st.targetPlatform,
                  st.targetToolchains,
                  st.targetRuntimes,
                  st.targetRuntimeProblems
                ) && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="btn btn--ghost"
                      disabled={busy}
                      onClick={() => doInstall(s.spec.id)}
                    >
                      {/* ⚠️ 装到哪台机器上必须写在按钮上。远程项目的设置页里,用户看着的是
                          VM 的那张表,而「安装」这两个字默认会被读成"装到我电脑上" ——
                          然后他会跑去 mac 上找那个目录。 */}
                      安装{onProjectMachine && !remote ? '' : `到「${targetName}」`}
                    </button>
                  </>
                )}
              </div>

              {/* 进度:没有百分比(远程那一档走轮询,拿不到 npm 的字节数)。
                  阶段 + 最近一行输出能回答"还活着吗"和"卡在哪一步",回答不了"还要多久" ——
                  编一个假的百分比会在 90% 上停三分钟,比没有更坏。 */}
              {progress[s.spec.id] && !failed[s.spec.id] && (
                <div className="settings__hint">
                  {PHASE_WORD[progress[s.spec.id]!.phase]}
                  {progress[s.spec.id]!.note ? ` · ${progress[s.spec.id]!.note}` : ''}
                </div>
              )}
              {/* npm 的原话要原样给人看,不许概括成「安装失败」—— 那句话里通常写着
                  到底是网络不通、源不对、还是磁盘满了,而这三件事的修法毫无关系。 */}
              {failed[s.spec.id] && <div className="settings__hint">⚠️ 没装上:{failed[s.spec.id]}</div>}
              {s.running.map((r) => (
                <div className="settings__hint" key={r.pid}>
                  跑着:pid {r.pid} · {r.root} · 内存 {fmtBytes(r.rss)}(峰值 {fmtBytes(r.peakRss)})· 启动用了{' '}
                  {Math.round(r.startupMs)}ms{!r.ready && ' · 还在握手'}
                </div>
              ))}
            </li>
          ))}
        </ul>

        <div className="settings__hint">
          {/* 决策 ⑥:阈值刻意空着,先观察。这行显示的就是那段观察期要攒的数 ——
              不显示的话,「用一段时间再定」到时候依然没有依据,只能再编一个。 */}
          {onProjectMachine && !remote ? '此刻' : `「${targetName}」上`}一共占 {fmtBytes(st.totalRss)}
          {st.budgetBytes == null ? ' · 没有设上限(先观察实际用量,再定阈值)' : ` · 上限 ${fmtBytes(st.budgetBytes)}`}
        </div>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={busy}
          onClick={() => apply(window.api.lsp.restart(undefined, machine))}
        >
          全部重启(改了条目、或者某个 server 卡住时用)
        </button>

        {/* 「已允许」那一行 —— **一次管到底的同意必须有一个收回去的地方**,否则它是一扇
            只能开不能关的门。没同意过的时候这一行整个不画:它会变成一句在解释一件
            没发生过的事。 */}
        {st.downloadConsent && (
          <div className="settings__hint">
            已允许 Selena 下载语言服务的程序 —— {fmtDay(st.downloadConsent.at)} 装「
            {st.servers.find((s) => s.spec.id === st.downloadConsent!.serverId)?.spec.name ??
              st.downloadConsent.serverId}
            」时给的,之后每一次下载都没有再问。{' '}
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                void window.api.lsp
                  .allowDownloads(null)
                  .then((c) => setSt((s) => (s ? { ...s, downloadConsent: c } : s)))
                  .catch(() => {})
                  .finally(() => setBusy(false))
              }}
            >
              撤销
            </button>
          </div>
        )}
      </div>

      {/* ⚠️ `setSt` 直接当 onChanged 用:加/移除那两个 handler 回的就是一份**新鲜的**
          `LspStatus`(主进程那头加完再 `status()` 一次)。再 `refresh()` 一趟只会多一次
          IPC,而且两份读数之间那一瞬表会闪。 */}
      <AddLanguage
        onChanged={setSt}
        target={st.target}
        platform={st.targetPlatform}
        toolchains={st.targetToolchains}
        runtimes={st.targetRuntimes}
        runtimeProblems={st.targetRuntimeProblems}
      />
    </>
  )
}
