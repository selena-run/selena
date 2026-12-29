// 命令的登记表、分类、以及「发现结果 × 用户配置」的合并 —— 这个功能的核心纯函数都在这儿。
//
// ## 两条钉死的设计
//
// ① **`RunTarget` 只有 `prod | nonprod`,故意没有 `unknown`。** 有 unknown 就会长出
//    "不知道所以不问"这条路,而它正好走在最危险的方向上。没有这一档,分类函数被迫二选一,
//    而兜底是 `prod` —— 猜错的代价不对称:把生产当测试 = 没提示就发了线上;把测试当生产 =
//    多点一次确认。
//
// ② **`KIND_INFO` 是 `Record<RunKind, …>`。** 将来加一档 kind 而不填这张表 = 编译错。
//    同 shared/panels.ts 与 shared/task-sources.ts 的"登记表不许拆成两半"。
//
// ⚠️ 零依赖(除了同目录的两个纯模块)。

import {
  makeCommandId,
  parseCommandId,
  type DiscoveredCommand,
  type RunSource
} from './run-discover'
import { dedupeLabels, isLabelLocked, labelFor } from './run-labels'

// ── 分类 ──────────────────────────────────────────────────────────────────────

export type RunKind = 'deploy' | 'change' | 'dev' | 'build' | 'test' | 'other'
/** 它打的是生产还是非生产。**没有 unknown**,见文件头。 */
export type RunTarget = 'prod' | 'nonprod'
export type RunTone = 'danger' | 'ok' | 'accent' | 'muted'
/** 渲染层那张组件表是 `Record<RunGlyphName, …>` —— 少画一枚当场类型报错。 */
export type RunGlyphName = 'upload' | 'sliders' | 'play' | 'box' | 'flask' | 'dot'
/** `'never'` 从不问;`'prod-only'` 只有打生产时问;`'always'` 每次都问。 */
export type ConfirmPolicy = 'never' | 'prod-only' | 'always'

export interface KindInfo {
  label: string
  tone: RunTone
  glyph: RunGlyphName
  /** 长驻(dev server / watch):按钮跑起来后变「停止」,不显示退出码。 */
  longRunning: boolean
  /** 跑完显示 ✓ / 退出码。**恒等于 `!longRunning`** —— 单测钉住,别让它们分头演化。 */
  showExitCode: boolean
  confirm: ConfirmPolicy
}

export const KIND_INFO: Record<RunKind, KindInfo> = {
  // `prod-only` 而不是 `always`:functree 的 deploy-dev 一天要发好几次,每次都拦一下会把用户
  // 训练成"看到确认就再点一次",真正危险的那次也就跟着过了。
  deploy: { label: '部署', tone: 'danger', glyph: 'upload', longRunning: false, showExitCode: true, confirm: 'prod-only' },
  // 「变更」—— 不是发版,但同样**不可逆**地动了某个环境:库迁移、terraform apply、helm upgrade、
  // 重启、reset/drop/truncate。
  //
  // ⚠️ 这一档是为了 confirm 才存在的,图标只是副产品。加它之前 `make migrate-prod`、
  // `terraform apply`、`make db-reset` 全部落进 `other`,而 other 的 confirm 是 'never' ——
  // 点一下就跑,一句都不问。
  //
  // 代价说在前面:`npm run migrate`(本地那条)名字里没有环境词,target 悲观兜底成 prod,
  // 于是它也会问一句。这是刻意的取舍 —— 多问一次可以在 ⋯ 里给这条命令永久关掉(存盘),
  // 而不问一次的代价是一库数据。
  change: { label: '变更', tone: 'danger', glyph: 'sliders', longRunning: false, showExitCode: true, confirm: 'prod-only' },
  dev: { label: '开发', tone: 'ok', glyph: 'play', longRunning: true, showExitCode: false, confirm: 'never' },
  build: { label: '构建', tone: 'accent', glyph: 'box', longRunning: false, showExitCode: true, confirm: 'never' },
  test: { label: '测试', tone: 'muted', glyph: 'flask', longRunning: false, showExitCode: true, confirm: 'never' },
  other: { label: '其它', tone: 'muted', glyph: 'dot', longRunning: false, showExitCode: true, confirm: 'never' }
}

/** kind 判定:**按序命中即止**。顺序本身就是规则的一部分,别改成 Record 遍历。 */
const KIND_RULES: ReadonlyArray<{ kind: RunKind; words: ReadonlySet<string> }> = [
  { kind: 'deploy', words: new Set(['deploy', 'release', 'publish', 'push', 'ship', 'rollout', 'rollback', 'upload']) },
  // 排在 dev/test/build **之前**:漏判的代价(一次不可逆操作没人拦)远大于误判
  // (多问一次,而且 `confirm: 'prod-only'` 会替我们兜住 —— `test:migrate` 名字里有 test,
  // target 判成 nonprod,归成 change 也照样不问)。
  //
  // `restart` 不会被 dev 那条的 `start` 抢走:分词是按 `- _ : . /` 切的,`restart` 是一个词。
  {
    kind: 'change',
    // 判据是「**不可逆**地动了某个数据存储或环境」。`down`(compose down / dev.sh down)
    // 刻意不在里面 —— 那是停,起回来就是了。
    words: new Set([
      'migrate',
      'seed',
      'apply',
      'destroy', // terraform destroy —— 这一条不拦说不过去
      'upgrade',
      'restart',
      'reset',
      'drop',
      'truncate',
      'prune'
    ])
  },
  { kind: 'dev', words: new Set(['dev', 'serve', 'start', 'watch', 'preview']) },
  {
    kind: 'test',
    words: new Set(['test', 'spec', 'e2e', 'coverage', 'lint', 'typecheck', 'types', 'verify', 'check', 'audit'])
  },
  { kind: 'build', words: new Set(['build', 'compile', 'bundle', 'package', 'pack', 'dist']) }
]

const NONPROD_WORDS = new Set([
  'dev',
  'test',
  'staging',
  'stage',
  'sit',
  'uat',
  'qa',
  'local',
  'beta',
  'sandbox',
  'canary',
  'preview'
])
const PROD_WORDS = new Set(['prod', 'production', 'prd', 'live', 'online', 'release'])

function words(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/**
 * 一条命令是什么档、打的是哪个环境。
 *
 * **名字优先,命令正文只在名字沉默时才说话** —— 否则 `deploy-dev` 调的脚本里只要出现
 * `prod` 字样(`deploy.sh backend dev` 那个脚本里到处都是 prod 分支)就会被判成发生产。
 */
export function classify(cmd: Pick<DiscoveredCommand, 'name' | 'body'>): { kind: RunKind; target: RunTarget } {
  const nameWords = new Set(words(cmd.name))
  let kind: RunKind = 'other'
  for (const rule of KIND_RULES) {
    if ([...rule.words].some((w) => nameWords.has(w))) {
      kind = rule.kind
      break
    }
  }
  const target = pickTarget(nameWords) ?? pickTarget(new Set(words(cmd.body))) ?? 'prod'
  return { kind, target }
}

// ── 「这条命令要不要现成的构建产物」──────────────────────────────────────────────
//
// 只有一个读者:宿主执行通道的准备阶段(`main/harness/host-exec.ts` 的 `buildHostExecScript`)。
// 它在跑用户那条命令之前会先 `node e2e/build-if-stale.mjs` —— 而 rsync `-a` 保 mtime,所以
// **"改完代码去调试"这个最常见的时刻必然触发一趟全量 build**。2026-09-09 实测:那趟里光
// `build:mobile` 一段就 9.49s,而 `npm run dev` 压根不读 `out/`(electron-vite dev 自己现打
// main/preload、renderer 走 dev server),整趟纯浪费;更糟的是这个仓库有多个会话共享同一个
// 工作区,那趟 build 会被别人写到一半的 typecheck 错误直接打挂成退出码 93 —— 于是 dev 起不来,
// 而报错说的是"在这台 mac 上 build 失败了",跟你想做的事毫无关系。
//
// ⚠️ **判据不能用 `kind`。** `KIND_RULES` 的 dev 词表是 `dev/serve/start/watch/preview` ——
//    `npm start`(= `electron-vite preview`,**真的**吃 `out/`)和 `npm run dev`(自己就是
//    编译器)落在同一档。拿 `KIND_INFO[kind].longRunning` 当判据会让 `npm start` 静默跑上
//    一版的产物,而那正是 `e2e/build-if-stale.mjs` 文件头痛斥的那类 bug(测的东西不是你
//    以为的那个),代价远大于省下来的十几秒。
//
// 所以方向**刻意保守**,同 `RunTarget` 那条(见文件头 ①):默认"要产物"(照旧 build),
// 只有明确认得出"它自己就是编译器"时才跳过。认不出的一律照旧 —— 多等十几秒,好过跑错代码。

/** 吃现成产物的词。先判它,所以 `dev:preview` 这种混合名字会保守地落到"要产物"。 */
const CONSUMES_BUILD_WORDS = new Set([
  'start', // npm start = electron-vite preview,读 out/
  'preview',
  'dist',
  // `serve` 归这边是**保守**的一手:`serve dist`(静态服务器)吃产物,而 `webpack serve` /
  // `ng serve` 自己编译。分不开,所以按代价大的那一侧算 —— 它只是拿不到本次优化,不会出错。
  'serve',
  // `e2e` 走到这张表来是 2026-10-22 补的,**它不改变任何现状**(兜底本来就是 true)——
  // 加它是为了给下面那张 OTHER_TOOLCHAIN 表画出边界:将来真有 `npm run e2e:iosbridge`
  // 这种"名字里带 ios、但真的要先 build 桌面端"的命令时,这一行让它落回"要产物"那侧。
  // 每条 `e2e:*` 都以 `node e2e/build-if-stale.mjs` 开头,它确实吃 `out/`。
  'e2e'
])

/** 「它自己就是编译器」的词 —— vite dev / nodemon watch 这类,不读 `out/`。 */
const SELF_COMPILING_WORDS = new Set(['dev', 'watch', 'hmr'])

/**
 * 「走的是另一条工具链」的词 —— 产物是别的平台的,和 Electron 的 `out/` 没有任何关系。
 *
 * 2026-10-22 加。起因是实测:点一次工具条上的「装到真机」(`npm run ios:device:install`),
 * 准备阶段先白跑一趟整个桌面端 build —— 那台 mac 上全量 **37.7s**(renderer 22.4s +
 * mobile 10.1s),而 iOS 那条链一个字节都不读 `out/`(它自己的产物是
 * `ios/Selena/Resources/Content/` 和 `Generated/Proto.swift`,由 `npm run gen:ios` 管)。
 *
 * ⚠️ **这张表认的是平台名,不是工具名**,所以它比上面两张表更容易误伤 —— 这一点必须说清楚:
 *    按钮命令的正文只有 `npm run ios:device:install` 这么几个字,`xcodebuild` 藏在脚本里,
 *    光认工具名救不了它。代价不对称这件事没变(误跳过 = 跑旧产物),所以配了两道防线:
 *      ① 顺序在 CONSUMES 之后 —— 名字里同时有 `e2e`/`start`/`dist`/`serve`/`preview` 的,
 *         一律落回"要产物";
 *      ② 跳过时 `host-exec` 打的那行话会**说明是哪一档**(别静默跳,见
 *         `buildHostExecScript` 里那条 ⚠️)。
 */
const OTHER_TOOLCHAIN_WORDS = new Set([
  'ios',
  'android',
  // 工具名也收着 —— 命令正文里直接出现它们时,结论比平台名更硬。
  'xcodebuild',
  'xcodegen',
  'devicectl',
  'simctl',
  'gradle',
  'gradlew', // `./gradlew` 不含分隔符,切出来就是这一个词,`gradle` 救不了它
  'flutter'
])

/** 跳过准备阶段 build 的理由。`null` = 不跳(照旧 build)。 */
export type BuildSkipReason = 'self-compiling' | 'other-toolchain'

/**
 * shell 的噪声片段(重定向 + `/dev/*` 设备路径)—— 分词之前要先剥掉。
 *
 * ⚠️ 不剥的后果 2026-10-22 当场撞到过:`… > /dev/null 2>&1` 里的 `/dev/null` 被切出一个
 *    `dev`,于是一条**真的要吃 `out/`** 的命令被判成"它自己就是编译器",静默跳过 build ——
 *    正是这个文件通篇在防的那种失效,而且方向反了(本该保守,结果变激进)。
 *    实测佐证:同一天两趟宿主执行,带 `>/dev/null` 的那趟打的是"自己就是编译器 —— 跳过",
 *    另一趟因为路径里有 `dist` 才走回了判据。
 *
 * 剥掉之后方向是**更保守**的:`cmd > dist.log` 里的 `dist` 也跟着没了,于是落回兜底的
 * "要产物"。宁可多 build 一趟。
 *
 * 第二趟替换(`/dev/*`)不能省:`/dev/null` 不只出现在重定向右边,`… 2>&1 | tee /dev/null`、
 * `cat /dev/null` 里它是**普通实参**,第一趟的重定向正则够不着,照样能切出一个 `dev`。
 */
function stripShellNoise(s: string): string {
  return s.replace(/\d*>>?\s*&?\s*\S+/g, ' ').replace(/\/dev\/\w+/g, ' ')
}

/**
 * 这条命令为什么可以跳过准备阶段的 build —— 不能跳就回 `null`。
 *
 * 判据取**命令正文的分词**(和 {@link classify} 共用 `words()`,别在别处再写一套切法),
 * 分词前先 {@link stripShellNoise}。拿正文而不是拿名字:这一路进来的是"要在 shell 里跑的
 * 那一整条"(`npm run dev`),名字那层已经在别处用掉了。
 */
export function buildSkipReason(command: string): BuildSkipReason | null {
  const ws = new Set(words(stripShellNoise(command)))
  // ⚠️ 别把第一个循环读成"是它认出了 npm start" —— **兜底本来就是"不跳"**,`npm start` 只命中
  //    这张表、走不走它答案都一样。这张表真正起作用的只有一处:两张表**同时**命中的混合名字
  //    (`dev:preview`、`watch:dist`、`e2e:ios`),它决定那时谁赢。词留全是为了让意图可读,
  //    也为了以后扩词时不至于悄悄翻案 —— 三个循环的**先后顺序**才是这里的判据本身。
  for (const w of ws) if (CONSUMES_BUILD_WORDS.has(w)) return null
  for (const w of ws) if (SELF_COMPILING_WORDS.has(w)) return 'self-compiling'
  for (const w of ws) if (OTHER_TOOLCHAIN_WORDS.has(w)) return 'other-toolchain'
  return null
}

/**
 * 这条命令会不会消费 `out/` 里的构建产物 —— 准备阶段要不要先 build 的唯一判据。
 *
 * 就是 {@link buildSkipReason} 的布尔投影。两个都留着:调用方要打那行"为什么跳过"的话时
 * 用前者,只关心跳不跳时用这个。
 */
export function consumesBuiltOutput(command: string): boolean {
  return buildSkipReason(command) === null
}

function pickTarget(ws: ReadonlySet<string>): RunTarget | null {
  // 非生产的词先看:`deploy-dev` 里 dev 和(正文里的)prod 可能同时出现,而名字里的 dev 才是
  // 作者的意思。
  for (const w of ws) if (NONPROD_WORDS.has(w)) return 'nonprod'
  for (const w of ws) if (PROD_WORDS.has(w)) return 'prod'
  return null
}

// ── 排序权重 ──────────────────────────────────────────────────────────────────

// deploy 与 change 是「动了某个环境」的一对,挨着排在最前。
const KIND_RANK: Record<RunKind, number> = { deploy: 0, change: 1, dev: 2, build: 3, test: 4, other: 5 }
/** 用户自己加的排在最前 —— "我特意加的"比"在 Makefile 里翻到的"是更强的信号。 */
const SOURCE_RANK: Record<RunSource, number> = { custom: 0, make: 1, just: 2, npm: 3, sh: 4 }

interface Rankable {
  kind: RunKind
  source: RunSource
  name: string
  id: string
}

/**
 * 默认顺序:档 → 出处 → 名字 → id。
 *
 * ⚠️ **写成逐段比较而不是拼一个字符串键。** 拼字符串要挑一个分隔符,而分隔符的码点会混进
 * 名字的比较里:用 `|`(0x7C)时 `deploy|…` 和 `deploy-dev|…` 在第 7 位比的是 `|` 与 `-`,
 * 于是 `deploy-dev` 排到了 `deploy` 前面 —— 一眼看不出来、单测才抓到的那种错。
 *
 * 末尾那段 id 是**全序保证**:`npm::build` 与 `npm:frontend:build` 的前三段完全相同
 * (排序不看 cwdRel),少了它两条并列,输出顺序就会跟着 discovered 的输入顺序变 —— 而
 * "打乱输入、输出不变"正是这一层要保证的事。
 */
function compareRank(a: Rankable, b: Rankable): number {
  const k = KIND_RANK[a.kind] - KIND_RANK[b.kind]
  if (k !== 0) return k
  const s = SOURCE_RANK[a.source] - SOURCE_RANK[b.source]
  if (s !== 0) return s
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

// ── 配置的形状 ────────────────────────────────────────────────────────────────

/** 用户对某一条的覆盖。**存 diff 不存快照** —— 没记的字段跟着启发式走,启发式将来改了老项目也能受益。 */
export interface CommandOverride {
  /** 手改的名字。**有值就永远赢**,任何自动命名都不再碰。见 run-labels 的文件头。 */
  label?: string
  kind?: RunKind
  target?: RunTarget
  /** 显式覆盖"要不要确认"。不记 = 跟着 KIND_INFO 的策略走。 */
  confirm?: boolean
  pinned?: true
  hidden?: true
}

/** 用户自己加的一条命令。 */
export interface CustomCommand {
  /** 必须以 `custom:` 开头 —— 防手改配置文件时用 custom 盖掉一条发现出来的命令。 */
  id: string
  name: string
  exec: string
  cwdRel: string
  doc: string
  /** 将来真要做「导出给团队」时,只导这一段;排序钉住永远留本机。 */
  origin: 'user'
}

export interface ProjectRunConfig {
  /** 全量可见顺序。**merge 的输出可以直接写回这里**(单测钉住这条)。 */
  order: string[]
  overrides: Record<string, CommandOverride>
  /** 第 3 级模型补名的缓存。和 overrides.label 分开存,见 run-labels 的文件头。 */
  autoLabels: Record<string, string>
  custom: CustomCommand[]
  // ⚠️ 这里原先有 `previewCommandId` —— 被指为本项目「实时预览」要跑的那条。
  //    **2026-08-18(I4)删了。** 它服务的是主进程那个 DevServerManager,而 dev server
  //    现在就是工具条上一条普通的长驻命令:跑起来、pty 里嗅到监听地址、自动开预览标签。
  //    留着这个字段就是留一个点了没反应的设置项 —— 那比删掉更糟。
  //    老配置里若还写着它,`coerceProjectConfig` 会在下一次写盘时把它悄悄丢掉,不报错。
  /** 上次见过的 id 全集,用来算「新冒出来的」。 */
  seen: string[]
  /**
   * 这个项目在**远程执行节点**上,而用户已经同意过「工具条按钮就在这台 mac 的验证镜像里跑」。
   *
   * 每个项目只问一次。问的是**这个项目的代码要不要落到你机器上跑**,而那件事一个项目只发生
   * 一次性质变化 —— 不是每条命令一次(那会退化成人无脑点「是」),也不是全局一次(换个项目
   * 就是换一份别人的代码)。本机项目上这个字段没有意义,读都不会读。
   *
   * ⚠️ 它**不是**权限位,红线闸(isRedlineBash)在 main 侧照常拦每一条命令。
   */
  hostExecOk?: boolean
  /**
   * 这个远程项目的工具条按钮**在哪儿跑**:缺席/false = 在执行节点(VM)里跑,true = 在这台 mac 上跑。
   *
   * 默认(缺席)是 VM —— 项目的代码、依赖、node_modules 都在那边,在那边跑才是"就地编译";
   * 打开它才把代码 rsync 到本机验证镜像里、用本机的工具链跑(hostExecOk 那一问就是为这条路)。
   *
   * ⚠️ **main 侧的这个字段是唯一权威**。渲染层调 `run:start` 时可以带 `onHost`,但那只用来
   * 记同意(见 hostExecOk),不能越过这里 —— 否则一个陈旧的渲染层状态就能把命令打到另一台机器上。
   * 本机项目上这个字段没有意义,读都不会读。
   */
  runOnHost?: boolean
}

export interface RunStoreFile {
  version: 1
  byProject: Record<string, ProjectRunConfig>
}

export function emptyProjectConfig(): ProjectRunConfig {
  return { order: [], overrides: {}, autoLabels: {}, custom: [], seen: [] }
}

// ── 合并的产物 ────────────────────────────────────────────────────────────────

export interface MergedCommand {
  id: string
  source: RunSource
  name: string
  cwdRel: string
  exec: string
  body: string
  doc: string
  /** 五级解析 + 撞名消歧之后的最终显示名。 */
  label: string
  /** 名字是用户手改的 —— UI 上那枚小锁,以及「恢复自动命名」可不可点。 */
  labelLocked: boolean
  kind: RunKind
  target: RunTarget
  /** 点下去要不要先确认一次(已经把 override 和启发式并好了)。 */
  confirm: boolean
  /** 上不上工具条。 */
  pinned: boolean
  hidden: boolean
  /** 配置里有、这次没扫到(切了分支 / stash 了)。**灰着留在浮层里,永不上条**。 */
  missing: boolean
  isNew: boolean
  // ⚠️ 原先还有 `isPreview`(被指为预览命令 ⇒ 条上不画它自己的按钮,入口只留「实时预览」)。
  //    I4 之后没有「实时预览」那个入口了 —— 那条命令**必须**画在条上,它才是起服务的唯一
  //    途径。所以这个字段连同它那两处过滤一起删了。
}

// ── 合并 ──────────────────────────────────────────────────────────────────────

/** 从 id 反推一条"只知道名字"的占位命令(配置里有、盘上没了的那些)。 */
function placeholderFor(id: string): DiscoveredCommand | null {
  const p = parseCommandId(id)
  if (!p) return null
  return { id, source: p.source, name: p.name, cwdRel: p.cwdRel, exec: '', body: '', doc: '' }
}

function customToDiscovered(c: CustomCommand): DiscoveredCommand {
  return { id: c.id, source: 'custom', name: c.name, cwdRel: c.cwdRel, exec: c.exec, body: c.exec, doc: c.doc }
}

/** 零配置时先替用户钉几颗,否则一条空按钮条毫无用处。 */
const DEFAULT_PIN_COUNT = 3

/**
 * 发现结果 × 用户配置 → 工具条要画的东西。
 *
 * ## 候选集:谁能出现在列表里
 *
 * 这次扫到的 + 用户自己加的 + **被用户动过但这次没扫到的**(在 `overrides` 里,或者被指为
 * 预览命令)。
 *
 * ⚠️ **`order` 不算"用户动过"。** 每次合并的输出都会被整份写回 `order`,所以历史上出现过的
 * 一切都在里面 —— 拿它当复活凭据的话,任何删掉的目标都会永远赖在列表里。`order` 只管顺序。
 *
 * ## 新命令插在哪
 *
 * **它那一档的末尾**,不是全表末尾(selena 有 42 条,末尾 = 永远看不见,而"新的能自动被看见"
 * 正是选自动解析的唯一理由),也不是最前(那会让"今天随手加的 npm run tmp"顶掉 make deploy)。
 * 已经排好序的锚点之间**绝不插入**。
 */
export function mergeCommands(
  discovered: readonly DiscoveredCommand[],
  cfg: ProjectRunConfig
): { list: MergedCommand[]; newIds: string[] } {
  const base = new Map<string, DiscoveredCommand>()
  for (const d of discovered) base.set(d.id, d)
  for (const c of cfg.custom) base.set(c.id, customToDiscovered(c))
  const onDisk = new Set(base.keys())

  // 复活:只认真正被动过的。
  const touched = new Set(Object.keys(cfg.overrides))
  for (const id of touched) {
    if (base.has(id)) continue
    const ph = placeholderFor(id)
    if (ph) base.set(id, ph)
  }

  const seen = new Set(cfg.seen)
  const firstContact = cfg.seen.length === 0

  // 先算出每条的一切(除了顺序和最终 label 的消歧)。
  const rows = new Map<string, MergedCommand>()
  for (const [id, d] of base) {
    const ov = cfg.overrides[id] ?? {}
    const guessed = classify(d)
    const kind = ov.kind ?? guessed.kind
    const target = ov.target ?? guessed.target
    const info = KIND_INFO[kind]
    const labelInput = { userLabel: ov.label, autoLabel: cfg.autoLabels[id] }
    rows.set(id, {
      id,
      source: d.source,
      name: d.name,
      cwdRel: d.cwdRel,
      exec: d.exec,
      body: d.body,
      doc: d.doc,
      label: labelFor(d, labelInput),
      labelLocked: isLabelLocked(labelInput),
      kind,
      target,
      confirm: ov.confirm ?? (info.confirm === 'always' || (info.confirm === 'prod-only' && target === 'prod')),
      pinned: ov.pinned === true,
      hidden: ov.hidden === true,
      missing: !onDisk.has(id),
      isNew: !firstContact && !seen.has(id)
    })
  }

  // 撞名消歧 —— functree 的 deploy 与 deploy-fe 说明的第一小句一模一样,而其中一颗发生产。
  const finalLabels = dedupeLabels(
    [...rows.values()].map((r) => ({ id: r.id, name: r.name, label: r.label, locked: r.labelLocked }))
  )
  for (const r of rows.values()) r.label = finalLabels.get(r.id) ?? r.label

  // 顺序:先按 order 排已知的,新面孔按 defaultRank 插进自己那一档的末尾。
  const ordered = cfg.order.filter((id) => rows.has(id))
  const known = new Set(ordered)
  const fresh = [...rows.keys()].filter((id) => !known.has(id))
  // 先把新面孔按默认序排好,再逐个插 —— 排序和插位用的是**同一个** compareRank,
  // 两处不同序的话"排好再插"会插到自相矛盾的位置上。
  fresh.sort((a, b) => compareRank(rows.get(a) as Rankable, rows.get(b) as Rankable))
  for (const id of fresh) {
    const row = rows.get(id) as Rankable
    let at = 0
    for (let i = 0; i < ordered.length; i += 1) {
      if (compareRank(rows.get(ordered[i]) as Rankable, row) <= 0) at = i + 1
    }
    ordered.splice(at, 0, id)
  }

  const list = ordered.map((id) => rows.get(id) as MergedCommand)

  // 零配置兜底:用户一颗都没钉过时,替他钉前几颗。**派生值,不写盘** —— 写了他就分不清
  // "我钉的"和"系统猜的",而且下次发现出更该钉的也没机会自动换。
  const anyPinned = Object.values(cfg.overrides).some((o) => o.pinned === true)
  if (!anyPinned) {
    let n = 0
    for (const c of list) {
      if (n >= DEFAULT_PIN_COUNT) break
      if (c.hidden || c.missing) continue
      c.pinned = true
      n += 1
    }
  }

  return { list, newIds: list.filter((c) => c.isNew).map((c) => c.id) }
}

// ── 排序的两个入口(拖拽与「上移/下移」共用) ─────────────────────────────────

/**
 * 把 `id` 挪到 `toIndex`。
 *
 * `toIndex` 的语义是「在**移除 id 之前**的数组里,插到哪个元素前面」;`=== length` 表示末尾。
 * 定成这个而不是"移除后的下标",是因为拖拽时手里只有"插入线画在第几行前面"这一个量。
 */
export function reorder(visible: readonly string[], id: string, toIndex: number): string[] {
  const from = visible.indexOf(id)
  if (from < 0) return [...visible]
  const clamped = Math.max(0, Math.min(toIndex, visible.length))
  if (clamped === from || clamped === from + 1) return [...visible]
  const out = [...visible]
  out.splice(from, 1)
  out.splice(clamped > from ? clamped - 1 : clamped, 0, id)
  return out
}

/** 「上移」/「下移」。和拖拽走同一个 `reorder`,所以两种交互只有一处逻辑要测。 */
export function moveBy(visible: readonly string[], id: string, delta: -1 | 1): string[] {
  const from = visible.indexOf(id)
  if (from < 0) return [...visible]
  const to = from + delta
  if (to < 0 || to >= visible.length) return [...visible]
  return reorder(visible, id, delta === 1 ? to + 1 : to)
}

// ── 读盘的兜底 ────────────────────────────────────────────────────────────────

const MAX_IDS = 500
const MAX_USER_LABEL = 24

function strList(raw: unknown, cap = MAX_IDS): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of raw) {
    if (typeof v !== 'string' || !v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= cap) break
  }
  return out
}

const KINDS = new Set<string>(Object.keys(KIND_INFO))

/** 逐字段 coerce。**坏字段用默认值,绝不整条丢** —— 丢一条 = 这个项目的钉住全没。 */
function coerceOverride(raw: unknown): CommandOverride | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: CommandOverride = {}
  if (typeof r.label === 'string' && r.label.trim()) out.label = r.label.trim().slice(0, MAX_USER_LABEL)
  if (typeof r.kind === 'string' && KINDS.has(r.kind)) out.kind = r.kind as RunKind
  if (r.target === 'prod' || r.target === 'nonprod') out.target = r.target
  if (typeof r.confirm === 'boolean') out.confirm = r.confirm
  if (r.pinned === true) out.pinned = true
  if (r.hidden === true) out.hidden = true
  return Object.keys(out).length > 0 ? out : null
}

function coerceCustom(raw: unknown): CustomCommand | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  const exec = typeof r.exec === 'string' ? r.exec.trim() : ''
  // 没有 exec 的留着只会让人点了没反应;id 不带前缀的是在拿 custom 盖一条发现出来的命令。
  if (!id.startsWith('custom:') || !exec) return null
  const name = typeof r.name === 'string' && r.name ? r.name : (parseCommandId(id)?.name ?? 'custom')
  return {
    id,
    name: name.slice(0, 60),
    exec,
    cwdRel: typeof r.cwdRel === 'string' ? r.cwdRel : '',
    doc: typeof r.doc === 'string' ? r.doc : '',
    origin: 'user'
  }
}

export function coerceProjectConfig(raw: unknown): ProjectRunConfig {
  const out = emptyProjectConfig()
  if (!raw || typeof raw !== 'object') return out
  const r = raw as Record<string, unknown>
  out.order = strList(r.order)
  out.seen = strList(r.seen)
  if (r.overrides && typeof r.overrides === 'object') {
    for (const [id, v] of Object.entries(r.overrides as Record<string, unknown>)) {
      const ov = coerceOverride(v)
      if (ov) out.overrides[id] = ov
    }
  }
  if (r.autoLabels && typeof r.autoLabels === 'object') {
    for (const [id, v] of Object.entries(r.autoLabels as Record<string, unknown>)) {
      // 值走和第 3 级同一个形状守卫 —— 手改文件塞进来的多行/超长同样挡在外面。
      if (typeof v === 'string' && v.trim()) out.autoLabels[id] = v
    }
  }
  if (Array.isArray(r.custom)) {
    for (const v of r.custom) {
      const c = coerceCustom(v)
      if (c) out.custom.push(c)
    }
  }
  // 只认 `true`。缺席 / 任何别的值 = 没同意过 —— 这一位只该由用户点出来,fail-closed。
  if (r.hostExecOk === true) out.hostExecOk = true
  // 同样只认 `true`:读坏了就回到默认的「在 VM 里跑」,那是不需要动这台 mac 的那一条路。
  if (r.runOnHost === true) out.runOnHost = true
  // ⚠️ 老配置里的 `previewCommandId` 在这里被**静默丢掉**(I4:那个概念没了)。不报错、
  //    不迁移:它唯一的作用是告诉一个已经不存在的 DevServerManager 该跑哪条命令,而那条
  //    命令本身还在工具条上好好待着 —— 用户失去的只是"它不画自己的按钮"这条隐藏规则。
  return out
}

/**
 * 整份 sidecar 的 coerce。**不写迁移**:这份数据随时能从盘上重建,丢的只是排序钉住和改过的
 * 名字;`version` 字段留着,将来真要迁时有据可依。
 */
export function coerceRunStore(raw: unknown): RunStoreFile {
  const out: RunStoreFile = { version: 1, byProject: {} }
  if (!raw || typeof raw !== 'object') return out
  const r = raw as Record<string, unknown>
  if (r.version !== 1) return out
  if (!r.byProject || typeof r.byProject !== 'object') return out
  for (const [pid, v] of Object.entries(r.byProject as Record<string, unknown>)) {
    if (!pid) continue
    out.byProject[pid] = coerceProjectConfig(v)
  }
  return out
}

// ── 自定义命令的 id ───────────────────────────────────────────────────────────

/** 造一个自定义命令的 id。`seq` 由调用方给(main 侧用配置里已有的条数),不用随机数 ——
 *  纯函数模块里不许有 Date.now()/Math.random(),否则单测没法钉。 */
export function makeCustomId(cwdRel: string, seq: number): string {
  return makeCommandId('custom', cwdRel, `c${seq.toString(36)}`)
}
