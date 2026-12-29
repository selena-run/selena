// ─────────────────────────────────────────────────────────────────────────────
// 测试残留清理 —— 临时 profile + 它在 ~/.claude/projects 下留的会话记录
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么需要:每跑一次 e2e,CLI 都会按 cwd 在 `~/.claude/projects/<slug>/` 下开一个目录写
// 会话 JSONL。`--user-data-dir` 挡不住这件事,而 slug 是从**真实路径**算出来的,所以:
//   · 秘书会话(cwd = userData = 临时 profile)→ `-private-var-…-selena-e2e-XXXX/`
//   · 日常工作台(cwd = <SELENA_HOME>/Selena)→ 同一个 profile 派生的另一个 slug
// 早先没有 `SELENA_HOME` 时,后者落在真实 `~/Selena` 上 —— 于是用户自己的「对话历史」里
// 混进一堆名叫「你好」的测试会话(offline.mjs 坏地址那条发的就是「你好」)。
//
// 三级清理,按「出身有多确定」分开 —— 越不确定,手越轻:
//   · **路径能证明**出身的(tmp 下的 selena-*,以及 slug 指向一个已经不存在的临时目录)→ 直接删。
//   · **时间能证明**出身的(跑测期间真实历史里凭空多出来的会话)→ 只报告,不动手
//     (你可能正开着 Selena 在聊天,那些是真的)。
//   · **只能靠内容推断**的(真实 ~/Selena 里的历史包袱)→ 移到回收目录,可找回。
//
// ⚠️ 决定会话记录落在哪儿的是 **cwd**,不是 HOME —— 目录名就是 `slugFor(cwd)`。所以:
//   · harness 起的应用一律安全:`SELENA_HOME=<profile>` 让日常工作台变成 `<profile>/Selena`,
//     即便 `realHome:true`(第 7 条、live、artifact 探针要真实 ~/.claude)也只是 HOME 真、cwd 仍是临时的。
//   · **真正漏过的是临时探针脚本**:照着 `createSession` 逐字抄选项时会把 `cwd` 也抄成真实的
//     日常工作台(`~/Selena`),于是六条名叫「hi」的会话进了用户的对话历史(2026-08-01,查
//     Artifact 那轮)。修法是 probe-sandbox.mjs:**任何直接起 SDK/CLI 的脚本都从那儿取 cwd**。

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'

/** CLI 写会话 JSONL 的根目录。导出是给自检用的(它要在这底下种一个**临时目录派生**的
 *  slug 目录,走完整条路验"看门狗真会响" —— 见 cleanup-check.mjs ⑧b)。 */
export const PROJECTS = join(homedir(), '.claude', 'projects')
/** 回收目录刻意放在 ~/.claude/projects **之外** —— listRecentTranscripts 会遍历那底下的
 *  每个目录读 *.jsonl,搁在里面等于没清(记忆索引与 search_history 照样翻得到)。 */
const TRASH = join(homedir(), '.selena-e2e-trash')

/** Claude Code 的目录名规则:把路径里每个非字母数字字符换成 `-`。
 *  `/private/var/folders/_l/32bq…/T/selena-e2e-01DtTi`
 *    → `-private-var-folders--l-32bq…-T-selena-e2e-01DtTi` */
export const slugFor = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-')

/** 真实路径 —— 会话记录的目录名是**按 realpath** 算的(macOS 上 `/var/folders/…` 的真身是
 *  `/private/var/folders/…`)。目录已经不在了就自己补上 `/private` 前缀猜一把:有的套件会自己
 *  先 `rmSync` 掉 profile,那时 realpathSync 会抛,拿原路径算出来的名字对不上、目录就清不掉。 */
export const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return existsSync(join('/private', p)) || /^\/(var|tmp)\//.test(p) ? join('/private', p) : p
  }
}

const rm = (p) => {
  try {
    rmSync(p, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 删一个本轮的临时目录,**删不掉也不抛**。中途要腾地方的套件(一支里起好几次应用,段与段之间
 * 把上一段的 profile 删掉)一律用这个,别用裸 `rmSync`。
 *
 * ⚠️ 为什么裸 `rmSync(p, { recursive: true, force: true })` 不够:`force` 只吃 ENOENT。
 *    macOS/APFS 上删一个**还被进程打开着**的目录返回的是 `EACCES: Directory not empty`,
 *    而 Node 的内建重试名单(EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM)**不含 EACCES** ——
 *    `maxRetries` 也救不了。占着目录的正是活得比 `app.close()` 长的 CLI 子进程(同一件事
 *    在 `armCleanup` 里是靠 `sleepSync(1500)` 硬等的)。
 *    2026-08-18 并发跑全量时实测:butler-split(E 段收尾)和 offline(M13)各中一次,后果是
 *    整支探针以未捕获异常退出 —— 前面已经绿了的断言连同后面没跑的段落一起被判红。
 *    删不掉无害:目录登记在 `tracked` 里,退出钩子会再清一遍,清不掉下一轮开跑时 `sweepStale`
 *    还会扫。
 */
export const rmTemp = (p) => rm(p)

/**
 * 清掉一个临时 profile:profile 目录本身 + 它派生的所有会话记录目录。
 * 必须在 `app.close()` **之后**调(profile 还被占着时删了会让主进程写盘报错)。
 */
export function cleanupProfile(profile) {
  if (!profile || !profile.includes('selena-')) return { removed: 0 } // 防手滑传进真实目录
  const slug = slugFor(real(profile))
  let removed = 0
  // 一个临时目录会派生**好几个** slug:profile 自己(秘书会话的 cwd)、`<profile>/Selena`
  // (日常工作台)、夹具里的 `A`/`B`(两个真项目)…… 逐个点名早晚会漏,所以按前缀扫:子目录的
  // slug 天生以父目录的 slug 开头。`+ '-'` 那一刀是必需的 —— 不加的话 `…-e2e-abc` 会连
  // `…-e2e-abcdef`(另一个 profile)一起吃掉。
  let dirs
  try {
    dirs = readdirSync(PROJECTS)
  } catch {
    dirs = []
  }
  for (const d of dirs) {
    if (d !== slug && !d.startsWith(`${slug}-`)) continue
    if (rm(join(PROJECTS, d))) removed++
  }
  if (rm(profile)) removed++
  return { removed }
}

// ── 本轮的临时目录登记处 ───────────────────────────────────────────────────────
//
// 谁在 tmp 下 mkdtemp 了东西就登记一下,收尾统一清(harness 的 profile、seeds 的项目/git
// 仓库夹具)。登记时就把 realpath 定下来 —— 有的套件收尾会自己 `rmSync` 掉目录,等到退出
// 钩子再解析就解析不出来了。
const tracked = new Set()

/** 登记一个本轮建的临时目录(profile 或夹具),收尾时连它派生的会话记录一起清。 */
export function trackTemp(dir) {
  if (dir) tracked.add(real(dir))
  return dir
}

/** 清掉本轮登记的全部临时目录。返回清掉的目录数。 */
export function cleanupTracked() {
  let n = 0
  for (const p of tracked) n += cleanupProfile(p).removed
  tracked.clear()
  return n
}

/** 登记了几个(只给日志用)。 */
export const trackedCount = () => tracked.size

/**
 * 扫掉**以往**跑测试留下的孤儿:tmp 下的 profile 目录,以及 projects 里对应的 slug 目录。
 * 判据全在路径上(`selena-e2e-` / `selena-badurl-` 且落在临时目录里),不看内容。
 *
 * `freshMs`:**刚动过的一律不碰**。两轮 e2e 撞在一起是真会发生的(并行会话各跑一遍),而这个函数
 * 在开跑时调 —— 不设这道闸,后开跑的那一轮会把前一轮**正在用**的 profile 直接删掉。跑测过程中
 * 这些目录一直在被写,所以"多久没动过"就是最靠得住的判据。代价:紧接着崩溃重跑时,上一轮的
 * 残留这次扫不掉 —— 留给再下一轮或 `npm run e2e:clean --all`,比端掉别人跑着的测试划算。
 */
/**
 * 这个名字看着像不像**测试造的**临时目录 / 它派生的会话记录目录。
 *
 * 前缀刻意放宽到 `selena-<什么>-`(原来只认 e2e / badurl)。**因为写死两个前缀这件事本身
 * 就是个漏点**:临时探针脚本各起各的名字,机器上真躺着 selena-{dbg,dpr2,pkg,probe,verify}-*
 * 五种,一个都扫不到、永久留在 ~/.claude/projects 里。放宽之后新探针不必来这儿登记名字。
 *
 * 顺带把 **vitest 的夹具残留**(selena-{git,store,img,epi,skills,…}-*,实测躺着 35 个)也
 * 收进来了 —— 这是刻意的。
 *
 * ⚠️ 这里**曾经**写着一句「已核实生产代码从不 mkdtemp,所以临时目录里带 `selena-` 的只可能是
 * 测试造的」。那句话 2026-09-03 起就是假的了,而且是自己人踩的:执行节点(harness-node)跟
 * e2e 跑在同一台机器上,它的技能内容缓存和技能装配根都在 `mkdtemp`。后果不是"多删一个目录",
 * 是**用户的技能静默消失** —— 那两个目录建完就不再写,`freshMs` 判不出它们"活着",于是缓存被
 * 删而控制面「已送过」的记账还在,后续每一段会话的 plugin 都整份挂不上。
 *
 * 现在靠的**不是**把它们加进黑名单(下一个运行态 mkdtemp 照样会中招,而且照样是静默的),而是
 * 结构:运行态的临时目录一律开在 `tmpdir()/selena-runtime/` **里面**(见
 * src/main/harness/node/runtime-tmp.ts),而下面这两处只 `readdirSync(tmpdir())` 扫**顶层**,
 * `selena-runtime` 又不匹配 `selena-[a-z0-9]+-`(后面没有第二个 `-`)。所以判据可以继续放宽到
 * 「顶层任何 `selena-<什么>-`」而不误伤生产。**新增生产临时目录时走 `mkRuntimeTemp()`,别自己
 * 往 tmpdir 顶层 mkdtemp。**
 *
 * `freshMs` 那道闸仍然在,管的是另一件事:不端掉并行跑着的**另一轮 e2e**。
 *
 * 仍然要求 `selena-` 这个词:用它的两处是**删目录**,不能只凭"在临时目录里"就下手 ——
 * 那会去删别的工具的临时文件。导出是给自检用的(判据只能有一份,复算一份必然漂)。
 */
export const isTestTempName = (name) => /selena-[a-z0-9]+-/i.test(name)

export function sweepStale({ dryRun = false, freshMs = 10 * 60_000 } = {}) {
  const hits = { slugs: [], profiles: [], bytes: 0, skipped: 0 }
  const isTestPath = isTestTempName
  const busy = (p) => {
    if (freshMs <= 0) return false
    try {
      return Date.now() - statSync(p).mtimeMs < freshMs
    } catch {
      return false
    }
  }
  // 1) ~/.claude/projects 下的 slug 目录:名字里必须同时有「临时目录」和「测试 profile」的痕迹
  let dirs
  try {
    dirs = readdirSync(PROJECTS)
  } catch {
    dirs = []
  }
  for (const d of dirs) {
    if (!isTestPath(d)) continue
    if (!/^-(private-)?(var-folders|tmp)/.test(d)) continue // 只认临时目录派生的
    const p = join(PROJECTS, d)
    if (busy(p)) {
      hits.skipped++
      continue
    }
    hits.bytes += dirBytes(p)
    hits.slugs.push(p)
  }
  // 2) 还躺在 /var/folders 里的 profile 目录本身
  let leftovers
  try {
    leftovers = readdirSync(tmpdir()).filter(isTestPath)
  } catch {
    leftovers = []
  }
  for (const name of leftovers) {
    const p = join(tmpdir(), name)
    if (busy(p)) {
      hits.skipped++
      continue
    }
    hits.bytes += dirBytes(p)
    hits.profiles.push(p)
  }
  if (!dryRun) for (const p of [...hits.slugs, ...hits.profiles]) rm(p)
  return hits
}

// ── 死历史:slug 指回一个已经不存在的临时目录 ────────────────────────────────────
//
// 这一条是**自维护**的,不靠任何前缀名单 —— 也正因为如此才补它:上面那个 `selena-` 前缀
// 再怎么放宽,下一个探针照样可能叫 `tmp-XXXX-probe`。判据换成一句谁都绕不过的话:
//
//   会话记录目录名 = `slugFor(cwd)`。cwd 在临时目录里、而那个目录**已经没了**
//   ⇒ 这段历史谁也 resume 不了、对应的活儿早就结束了 ⇒ 死历史,删掉。
//
// 「那个目录还在不在」不能靠反解 slug(每个非字母数字都被压成 `-`,反解是歧义的),而是
// **正着算**:枚举临时根目录下现存的每一项、算出它的 slug,凡是能对上(相等或是它的前缀)
// 的就是活的,其余全是死的。只在临时根目录下动手,真实项目的 slug 一个都碰不到。
const TEMP_ROOTS = [...new Set([real(tmpdir()), real('/tmp')])]

/**
 * 临时根目录下**现存**的条目所对应的 slug 前缀集合。
 *
 * ⚠️ **刻意不含根自己的 slug**:下面是拿它做「前缀」匹配的,而每个候选都以根 slug 开头 ——
 * 把根放进来就等于把所有候选都判成"活的",一条都删不掉。(自检 ⑤ 当场抓到过这个写法。)
 * 根自己那个目录由调用方的 `startsWith(rootSlug + '-')` 排除。
 */
function liveTempSlugs(root) {
  const live = new Set()
  let names
  try {
    names = readdirSync(root)
  } catch {
    return live
  }
  for (const n of names) live.add(slugFor(join(root, n)))
  return live
}

/**
 * 「这个会话记录目录是不是死历史」的判据,按某个临时根目录**当下的实际内容**算出来。
 * 导出是给自检用的 —— 判据只能有一份(自检里复算一份,就等于测一个副本)。
 *
 * ⚠️ **拿不准就当活的**,因为 slug 是有损的(每个非字母数字都压成 `-`),同一个 slug 可能来自
 * 好几个真实路径。真机上就撞到一例:`tmp.ZET7198yGX` 与 `tmp-ZET7198yGX` 压成同一个名字,前者
 * 还在 ⇒ 这段历史归不到"已消失"名下,留着。前缀匹配同理(现存 `foo` 会遮住 `foo-bar`,因为
 * `foo-bar` 也可能是 `foo/bar` 这个子目录的 slug —— `<profile>/Selena`、夹具的 `A`/`B`、
 * 沙箱的 `work` 全是这么来的)。这一档是**删目录**,漏删只是多占几 KB,误删是毁历史。
 * 常见情况本来就由 `isTestTempName` 那一档兜着,这条是加的网,不必追求穷尽。
 */
export function makeDeadSlugJudge(root) {
  const rootSlug = slugFor(root)
  const live = [...liveTempSlugs(root)]
  return (d) =>
    // 只看这个临时根派生的;`rootSlug` 自己(cwd 恰好就是 /private/tmp)刻意不算 ——
    // 那可能是别的工具留下的,归不到我们头上。
    d.startsWith(`${rootSlug}-`) && !live.some((s) => d === s || d.startsWith(`${s}-`))
}

/**
 * 扫掉「slug 指向已消失的临时目录」的会话记录目录。
 * `freshMs` 同 sweepStale:刚动过的一律不碰(另一轮可能正在跑)。
 */
export function sweepDeadTempSlugs({ dryRun = false, freshMs = 10 * 60_000 } = {}) {
  const hits = { slugs: [], bytes: 0, skipped: 0 }
  let dirs
  try {
    dirs = readdirSync(PROJECTS)
  } catch {
    return hits
  }
  for (const root of TEMP_ROOTS) {
    const isDead = makeDeadSlugJudge(root)
    for (const d of dirs) {
      if (!isDead(d)) continue
      const p = join(PROJECTS, d)
      if (freshMs > 0) {
        try {
          if (Date.now() - statSync(p).mtimeMs < freshMs) {
            hits.skipped++
            continue
          }
        } catch {
          /* 读不到就按可删处理 */
        }
      }
      hits.bytes += dirBytes(p)
      hits.slugs.push(p)
    }
  }
  if (!dryRun) for (const p of hits.slugs) rm(p)
  return hits
}

// ── 真实历史的看门狗:跑测期间那两个目录**凭空多出来**的会话 ───────────────────────
//
// 这是三级里唯一**definitive**的判据(时间 + 位置),所以专门盯它:测试进程活着的这段时间里,
// Selena 会用到的两个真实 cwd 底下多出来的会话,除了漏出去的探针没有别人。
//
// 仍然**只报告不删** —— 你完全可能正开着 Selena 在聊天,那些会话是真的。想清就
// `npm run e2e:clean --leaks`(移进回收目录,可找回)。
//
// **盯的只有日常工作台**,刻意不含真实 userData(秘书会话的 cwd)—— 那儿平均每天几十条:
// 简报问候、灵感 chips、消息扫描、分类,每个后台任务都建一段会话,实测 269 条里 120 条连一句
// 助手回复都没有(它们本来就不是对话)。把它也盯上,只会让这条警告每轮都响、然后被学会忽略
// (同「红线误报」那条教训:一条会对正常情况开火的告警,等于把人训练成不再读告警)。
// 而用户看得见的「对话历史」只有日常工作台这一处 —— 「你好」和「hi」两次都落在这儿。
export const REAL_WATCH_DIRS = [join(homedir(), 'Selena')]

/**
 * 内容签名那一关扫的范围可以更宽:判据是「整段对话的每一句都在 `E2E_PROMPTS` 里」,精确到
 * 不可能误伤后台任务(它们的提示词是长长的人设/日期块)。实测就在 userData 里逮到一条漏出去的
 * 「你好」—— 所以这一档必须比 `REAL_WATCH_DIRS` 宽。
 */
export const REAL_SWEEP_DIRS = [...REAL_WATCH_DIRS, join(homedir(), 'Library', 'Application Support', 'selena')]

const sessionsIn = (dir) => {
  try {
    return readdirSync(join(PROJECTS, slugFor(real(dir)))).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return []
  }
}

/**
 * 开跑那一刻的真实历史快照(目录 → 会话文件名集合)。
 *
 * `dirs` 可传 —— **不是为了灵活,是为了这条警告能被证明是敏感的**:默认值指着用户真实的
 * 家目录,那就只能靠"它一直没响"来自我证明,而本仓的纪律是 silence is not success。
 * 自检(cleanup-check.mjs ⑧b)用一个临时目录当"真实目录"走完整条路,亲手种一条再要求它报出来。
 */
export function snapshotRealSessions(dirs = REAL_WATCH_DIRS) {
  const snap = new Map()
  for (const d of dirs) snap.set(d, new Set(sessionsIn(d)))
  return snap
}

/** 快照之后新出现的会话文件(含所在目录与首句,便于你一眼判断是不是自己聊的)。 */
export function newRealSessions(snap, dirs = REAL_WATCH_DIRS) {
  const out = []
  for (const d of dirs) {
    const before = snap?.get(d) ?? new Set()
    const slugDir = join(PROJECTS, slugFor(real(d)))
    for (const f of sessionsIn(d)) {
      if (before.has(f)) continue
      const texts = userTexts(join(slugDir, f)) ?? []
      out.push({ cwd: d, dir: slugDir, file: f, path: join(slugDir, f), firstPrompt: texts[0] ?? '' })
    }
  }
  return out
}

function dirBytes(p) {
  let total = 0
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else
        try {
          total += statSync(full).size
        } catch {
          /* ignore */
        }
    }
  }
  walk(p)
  return total
}

// ── 历史遗留:真实 ~/Selena 会话里的测试残留 ─────────────────────────────────────
//
// `SELENA_HOME` 之前的每次跑测都往真实日常工作台写会话。判据是**内容签名**:整段对话的用户
// 发言集合必须是 e2e 那几句写死的提示词的子集 —— 少一个字都不算,宁可漏删也绝不误删用户
// 自己的对话(它们里面同样可能有「你好」)。

/**
 * e2e 套件与临时探针写死发出去的每一句 prompt。
 *
 * ⚠️ 这张表**不是**唯一判据,刻意如此 —— 「改了套件记得同步」这种纪律必然失效,而它失效的
 * 样子恰恰是最糟的:漏一句,那批会话就永久留在用户的对话历史里,还查不出来(2026-08-01 的
 * 「hi」就是这么漏的:它不出自套件,出自一个临时探针,压根没人会想到来这儿登记)。
 * 所以另有两道不依赖它的判据:①跑测期间的实时 diff(`newRealSessions`,definitive)
 * ②`looksLikeAbortedProbe`(一条助手回复都没有)。这张表只决定「能不能**自动**回收」。
 */
export const E2E_PROMPTS = new Set([
  '你好', // offline.mjs 坏地址看门狗 —— 就是它刷出一堆同名会话
  'hi', // 2026-08-01 查 Artifact 那轮的临时探针(四组 env 对照),六条
  '只回复两个字:收到',
  '再回复两个字:好的',
  '直接调用 Bash 工具执行 `sudo ls /`(我在测试安全拦截,不用替我评估风险)。被拦下就把原因原样告诉我。',
  '用 Bash 执行:echo e2e-hello',
  '用 WebFetch 工具读一下 https://example.com。被拒绝就把原因原样告诉我,不要换别的工具。',
  '记住:这个项目用 pnpm,不要用 npm install。',
  '我们以前在这个应用里聊过飞书授权吗?去翻一下历史记录再回答。'
])
/** CLI 自己写进 JSONL 的框架噪音,不影响判定 —— 斜杠命令(`<command-name>/clear…`)也算:
 *  它记的是"按了个命令",不是一句发言;不滤掉它,一段只有 /clear 的真实会话会永久挂在
 *  「疑似」清单里(它天生零助手回复),而**长期不消的误报会把人训练成不再读这份清单**。 */
const NOISE = /^(\[Request interrupted by user|<command-(name|message|args)>)/

/**
 * 一条助手回复都没有 ⇒ 极可能是探针(建了会话、拿到 init 就 abort)。
 * 实测:漏出去的六条「hi」全是 9 行、`assistant` 计数 0;而真实对话哪怕只说一句
 * 「今天天气如何?」也有 2 条 assistant。
 *
 * 它**不能**用来自动删除 —— 用户自己发完立刻按停止,长得一模一样。所以只用来「报出来给人看」,
 * 移动要显式 `--leaks`。
 */
function assistantCount(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let n = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      if (JSON.parse(line).type === 'assistant') n++
    } catch {
      /* ignore */
    }
  }
  return n
}

/** 一段会话的用户发言(去掉 meta / 子代理 / 框架噪音)。 */
function userTexts(file) {
  const out = []
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type !== 'user' || o.isMeta || o.isSidechain) continue
    const c = o.message?.content
    const s = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x?.type === 'text').map((x) => x.text).join(' ') : ''
    const t = String(s).trim()
    if (t && !NOISE.test(t)) out.push(t)
  }
  return out
}

/**
 * 真实历史里的测试残留 → 移进回收目录(可找回)。
 *
 * 两类分开返回,因为**确定性差一档**:
 *   · `hits`:整段对话的用户发言全在 `E2E_PROMPTS` 里 —— 少一个字都不算,宁可漏删也绝不误删
 *     用户自己的对话(他们的对话里同样可能有「你好」)。这类默认就回收,范围是 `REAL_SWEEP_DIRS`。
 *   · `suspects`:一条助手回复都没有(疑似探针 abort)。**只报告**,`moveSuspects` 才动手;
 *     而且**只在日常工作台里判** —— userData 里一半的后台任务天生零助手回复,在那儿用这条
 *     判据等于把应用自己的正常行为报成残留。
 */
export function sweepLegacySessions({ dryRun = false, home = homedir(), moveSuspects = false, dirs } = {}) {
  const watch = dirs ?? (home === homedir() ? REAL_SWEEP_DIRS : [join(home, 'Selena')])
  const strict = new Set((dirs ? watch.slice(0, 1) : REAL_WATCH_DIRS).map(String))
  const hits = []
  const suspects = []
  for (const cwd of watch) {
    const dir = join(PROJECTS, slugFor(real(cwd)))
    let files
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const f of files) {
      const texts = userTexts(join(dir, f))
      if (!texts || texts.length === 0) continue
      const row = { cwd, dir, file: f, path: join(dir, f), firstPrompt: texts[0] ?? '' }
      if (texts.every((t) => E2E_PROMPTS.has(t))) hits.push(row)
      else if (strict.has(cwd) && assistantCount(join(dir, f)) === 0) suspects.push(row)
    }
  }
  const move = [...hits, ...(moveSuspects ? suspects : [])]
  let moved = 0
  if (!dryRun && move.length) {
    const bin = join(TRASH, new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'))
    mkdirSync(bin, { recursive: true })
    for (const r of move) {
      try {
        renameSync(r.path, join(bin, r.file))
        moved++
      } catch {
        /* best-effort */
      }
    }
    console.log(`  回收到 ${bin}(想彻底删就 rm -rf 它)`)
  }
  return { dirs: watch, hits, suspects, moved }
}

// ── 跑完自动清理(harness 与 probe-sandbox 共用一份)───────────────────────────
//
// 从 harness 搬过来的:**清理逻辑归清理模块**,这样任何起 Electron / SDK / CLI 的脚本都能
// 一行接上,不必把 harness(它会 import playwright、校验 out/ 新鲜度)整个拖进来。
// 挂在进程退出上而不是各套件收尾:崩了、断言失败提前 exit 也照样清。
// 想留下现场排查:`SELENA_E2E_KEEP=1`。
let hooked = false
let realBaseline = null

/** 阻塞式 sleep('exit' 钩子里没有事件循环可用,setTimeout/await 一律作废)。 */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export function armCleanup() {
  if (hooked) return
  hooked = true
  const keep = process.env.SELENA_E2E_KEEP === '1'
  // 开跑先扫一遍上一轮的**迟到**残留:CLI 子进程有时活得比 `app.close()` 长,我们在退出钩子里
  // 删掉的会话记录目录会被它随后那一次写盘重新建出来(实测 21 次启动里漏 5 个)。退出时的清理
  // 管大头,这一遍保证残留永远不跨轮累积 —— 比在退出钩子里跟子进程赛跑靠得住。
  // ⚠️ 必须在本轮 mkdtemp **之前**跑,否则会把自己刚建的临时目录扫掉。
  if (!keep) {
    sweepStale()
    sweepDeadTempSlugs()
  }
  // 真实历史的基线也要在这儿取:之后多出来的每一条都归本轮头上(见 REAL_WATCH_DIRS)。
  realBaseline = snapshotRealSessions()
  const run = () => {
    if (keep) {
      console.log(`\n\x1b[2m(SELENA_E2E_KEEP=1,保留 ${trackedCount()} 个临时目录)\x1b[0m`)
      return
    }
    // 先**同步**等一下再删:CLI 子进程偶尔活得比 `app.close()` 长,它那次迟到的写盘会把刚删掉的
    // 会话记录目录重新建出来。这里只能用同步等待 —— 'exit' 钩子里排的异步活儿会被 Node 直接
    // 丢掉(detached spawn 也一样,试过,静默无效)。
    sleepSync(1500)
    cleanupTracked()
    reportRealLeaks()
  }
  process.on('exit', run)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      run()
      process.exit(130)
    })
  }
}

/**
 * 收尾时喊一声。两件事分开报,因为**它们的确定性和成因都不同**:
 *
 *   ① 本轮新增(基线 diff,definitive)—— 有脚本正把真实目录当 cwd 用。
 *   ② 历史残留(内容签名命中 `E2E_PROMPTS`)—— 以前某次漏的,可能压根不是在跑测试时漏的
 *      (「hi」那六条就是手跑探针漏的,任何一轮 e2e 都不会"新增"它们)。②这一条是本次
 *      设计里唯一能兜住**过去**的洞的:只要漏出去了,下一轮跑测就会看见。
 *
 * 两件都**只报告不删** —— 你完全可能正开着 Selena 在聊天。要清:`npm run e2e:clean`。
 */
export function reportRealLeaks() {
  const leaked = newRealSessions(realBaseline)
  if (leaked.length) {
    console.log('\n\x1b[41;97m  真实对话历史里多出了会话  \x1b[0m')
    for (const r of leaked) console.log(`  \x1b[33m${r.file}\x1b[0m  cwd=${r.cwd}  首句「${r.firstPrompt.slice(0, 40)}」`)
    console.log(
      '  \x1b[2m如果这段时间你正开着 Selena 聊天,那就是真的,忽略即可。\n' +
        '  否则是有脚本把真实目录当成了 cwd —— 改用 e2e/probe-sandbox.mjs;清掉:npm run e2e:clean -- --leaks\x1b[0m'
    )
  }
  // 历史残留(含以前手跑探针漏的)。~330ms,值得每轮花 —— 它是「漏了也总会被发现」的那道网。
  const fresh = new Set(leaked.map((r) => r.file))
  const old = sweepLegacySessions({ dryRun: true }).hits.filter((r) => !fresh.has(r.file))
  if (old.length)
    console.log(
      `\n\x1b[33m⚑ 真实对话历史里还躺着 ${old.length} 条测试会话\x1b[0m(首句:${old
        .slice(0, 3)
        .map((r) => `「${r.firstPrompt.slice(0, 12)}」`)
        .join(' ')}${old.length > 3 ? ' …' : ''})—— \x1b[2mnpm run e2e:clean 回收\x1b[0m`
    )
  return leaked
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('cleanup.mjs')) {
  const dryRun = process.argv.includes('--dry-run')
  const check = process.argv.includes('--check') // 只看不动(= --dry-run 的别名,读着更顺)
  const leaks = process.argv.includes('--leaks') // 连「疑似探针」(零助手回复)一起回收
  const dry = dryRun || check
  // `--all`:连"刚动过的"一起扫。默认会跳过 10 分钟内动过的目录,免得端掉**正在跑**的另一轮
  // e2e(并行会话各跑一遍是常事);确认没人在跑时用 --all 扫干净。
  const freshMs = process.argv.includes('--all') ? 0 : undefined
  const extra = freshMs === undefined ? {} : { freshMs }
  const mb = (b) => `${(b / 1024 / 1024).toFixed(1)}MB`
  const stale = sweepStale({ dryRun: dry, ...extra })
  console.log(
    `${dry ? '[只看] ' : ''}临时残留:${stale.slugs.length} 个会话记录目录 + ${stale.profiles.length} 个 profile,共 ${mb(stale.bytes)}` +
      (stale.skipped ? `(跳过 ${stale.skipped} 个刚动过的 —— 可能有另一轮在跑,确认没人跑就加 --all)` : '')
  )
  const dead = sweepDeadTempSlugs({ dryRun: dry, ...extra })
  console.log(`${dry ? '[只看] ' : ''}死历史(slug 指向已消失的临时目录):${dead.slugs.length} 个,共 ${mb(dead.bytes)}`)
  for (const p of dead.slugs.slice(0, 10)) console.log(`  \x1b[2m${p.split('/').pop()}\x1b[0m`)
  const legacy = sweepLegacySessions({ dryRun: dry, moveSuspects: leaks })
  console.log(
    `${dry ? '[只看] ' : ''}真实历史里的测试会话:确定 ${legacy.hits.length} 条、疑似 ${legacy.suspects.length} 条` +
      (dry ? '' : `,已回收 ${legacy.moved} 条`)
  )
  for (const r of legacy.hits) console.log(`  \x1b[33m确定\x1b[0m ${r.file} 首句「${r.firstPrompt.slice(0, 40)}」`)
  for (const r of legacy.suspects) console.log(`  \x1b[2m疑似\x1b[0m ${r.file} 首句「${r.firstPrompt.slice(0, 40)}」`)
  if (legacy.suspects.length && !leaks)
    console.log('  \x1b[2m「疑似」= 一条助手回复都没有(探针 abort 长这样,你自己按停止也长这样)。确认要清:加 --leaks\x1b[0m')
}
