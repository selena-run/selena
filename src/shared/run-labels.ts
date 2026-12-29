// 按钮上那几个中文字是怎么来的 —— 五级解析,人工改名锁死。
//
//   1. 用户手改的名字        ← 有值就赢,下面四级一律不碰
//   2. 作者写的 ## 说明      ← 零成本、最准(functree 的 16 个 make 目标 100% 覆盖)
//   3. 模型补的名字          ← 默认关,只对 2、4 都不理想的跑一次,结果落盘
//   4. 词表合成              ← 确定性,覆盖标准 npm 脚本名
//   5. 原名                  ← 兜底
//
// ## 为什么第 1 级的锁是**结构性**的
//
// 用户改的名字存在 `overrides[id].label`,模型补的存在另一个字段 `autoLabels[id]`。于是
// 「这条被人改过」这件事**就是** `overrides[id].label` 存不存在 —— 不需要一个 `labelSource`
// 之类的标记位,也就不会出现"标记说是用户改的、字段里却是模型写的"这种失配。
//
// ## 第 4 级的天花板,说在前面
//
// 词表是**分词 + 查表 + 拼接**,不是翻译。它会产出一批"能看懂但读着生硬"的名字
// (`hooks:install` → 「hooks 安装」)。这是刻意的:**未命中的词原样保留,不瞎猜** —— 一个
// 半中半英但对得上的名字,比一个通顺却指错东西的名字安全得多(按钮点下去是要发生产的)。
// 真正读着别扭的那几条,交给第 3 级或者用户自己改一次。
//
// ⚠️ 零依赖。同 src/shared/task-sources.ts 的纪律。

import type { DiscoveredCommand } from './run-discover'

// ── 显示宽度 ──────────────────────────────────────────────────────────────────

/**
 * 按钮名的上限,单位是**显示宽度**(宽字符算 2,其余算 1)—— 按字符数截会让
 * 「Python agent 单元测试」和「三语言测试覆盖率全跑」这两个宽度差一倍的串被同等对待。
 * 20 ≈ 10 个汉字,是 28px 高的工具条上一颗按钮不挤的极限。
 */
export const MAX_LABEL_UNITS = 20

/**
 * 这个码点占两格吗 —— wcwidth 的宽字符区段,写成**码点算术**而不是正则字符类。
 *
 * 理由是这个文件里满是中文注释:区段边界若写成字面量,没人能一眼看出哪个字是边界、哪个是
 * 不小心粘进来的 —— 而写错一个边界的症状是"某几个字的宽度算错了",要等按钮被截歪才发现。
 */
export function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // 韩文字母
    (cp >= 0x2e80 && cp <= 0xa4cf) || // 部首 / 假名 / 汉字 / 注音
    (cp >= 0xac00 && cp <= 0xd7a3) || // 韩文音节
    (cp >= 0xf900 && cp <= 0xfaff) || // 兼容汉字
    (cp >= 0xfe30 && cp <= 0xfe6f) || // 兼容形式
    (cp >= 0xff00 && cp <= 0xff60) || // 全角
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd) // 扩展区
  )
}

function charWidth(ch: string): number {
  return isWide(ch.codePointAt(0) ?? 0) ? 2 : 1
}

export function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) w += charWidth(ch) // for…of 按码点走,代理对不会被拆成两个 1
  return w
}

/** 超长就截断 + 省略号。完整那句永远还在 tooltip 里,所以截狠一点不丢信息。 */
export function clampLabel(s: string, max = MAX_LABEL_UNITS): string {
  if (displayWidth(s) <= max) return s
  let out = ''
  let w = 0
  for (const ch of s) {
    const next = w + charWidth(ch)
    if (next > max - 2) break // 留 2 格给省略号
    out += ch
    w = next
  }
  return `${out.trimEnd()}…`
}

// ── 第 2 级:作者写的说明 ─────────────────────────────────────────────────────

/**
 * 说明的**第一小句**就是按钮名。作者写说明时天然把最重要的放在最前,后面括号里那些
 * (机器名、依赖、注意事项)是给 tooltip 的。
 *
 *   部署线上机(web-prod-01) 的 后端+agent      -> 部署线上机
 *   跑核心功能回归用例(单元+集成,与开发库隔离)      -> 跑核心功能回归用例
 *   本地开发编排:后端(air 热重载) + Agent(uvicorn)  -> 本地开发编排
 *
 * 说明里的目标名已经在 run-discover 的 stripDocName 剥过了,这里不再管。
 */
const DOC_CUT = /[（(，,。；;、：:]/

export function docLabel(doc: string): string {
  const trimmed = doc.trim()
  if (!trimmed) return ''
  const cut = trimmed.search(DOC_CUT)
  const head = (cut > 0 ? trimmed.slice(0, cut) : trimmed).trim()
  return head ? clampLabel(head) : ''
}

// ── 第 4 级:词表 ─────────────────────────────────────────────────────────────
//
// 两张表,区别只在**拼接时的位置**:限定词提到最前(中文的修饰语在前),动作词保持原序。
//   deploy-fe        -> [前端] + [部署]     -> 前端部署
//   typecheck:mobile -> [手机] + [类型检查] -> 手机类型检查
//
// 加词只改这两张表 —— 它们是这一级的唯一真值,别在别处再写一份映射。

/** 动作词。保持在名字里的相对顺序。 */
const ACTION: Record<string, string> = {
  build: '构建',
  compile: '编译',
  bundle: '打包',
  start: '启动',
  serve: '服务',
  run: '运行',
  preview: '预览',
  watch: '监听',
  dist: '分发',
  test: '测试',
  spec: '测试',
  e2e: '端到端',
  unit: '单测',
  smoke: '冒烟',
  bench: '基准',
  coverage: '覆盖率',
  lint: '检查',
  format: '格式化',
  fmt: '格式化',
  typecheck: '类型检查',
  types: '类型检查',
  check: '检查',
  verify: '校验',
  audit: '审计',
  package: '打包',
  pack: '打包',
  install: '安装',
  publish: '发布',
  release: '发版',
  deploy: '部署',
  rollout: '上线',
  rollback: '回滚',
  upload: '上传',
  sync: '同步',
  migrate: '迁移',
  seed: '播种',
  clean: '清理',
  prune: '清理',
  reset: '重置',
  restart: '重启',
  apply: '应用',
  upgrade: '升级',
  drop: '删除',
  truncate: '清空',
  fix: '修复',
  docs: '文档',
  doc: '文档',
  gen: '生成',
  generate: '生成',
  codegen: '代码生成',
  analyze: '分析',
  report: '报告',
  setup: '初始化',
  init: '初始化',
  help: '帮助'
}

/**
 * 限定词(平台 / 语言 / 环境)。拼接时**提到最前**。
 *
 * `dev` 只放这张表、不放动作表 —— 放动作表的话 `serve:dev` 会拼成「服务开发」;放这里则是
 * 「开发服务」,而单独一个 `dev`(selena 的主命令)拼出来仍然是「开发」,两头都对。
 */
const QUALIFIER: Record<string, string> = {
  // 平台 / 层
  fe: '前端',
  frontend: '前端',
  be: '后端',
  backend: '后端',
  server: '服务端',
  client: '客户端',
  api: '接口',
  web: '网页',
  mobile: '手机',
  phone: '手机',
  ios: 'iOS',
  android: '安卓',
  desktop: '桌面',
  node: 'Node',
  browser: '浏览器',
  // 语言
  go: 'Go',
  py: 'Python',
  python: 'Python',
  rs: 'Rust',
  rust: 'Rust',
  java: 'Java',
  ts: 'TypeScript',
  js: 'JavaScript',
  // 环境
  dev: '开发',
  local: '本地',
  staging: '预发',
  stage: '预发',
  sit: 'SIT',
  uat: 'UAT',
  qa: 'QA',
  beta: 'Beta',
  canary: '灰度',
  sandbox: '沙箱',
  prod: '生产',
  prd: '生产',
  production: '生产',
  live: '线上',
  online: '线上'
}

/** 名字怎么切词。`- _ : . /` 和空白都算分隔。 */
export function tokenize(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[-_:./\s]+/)
    .filter(Boolean)
}

/** 两段之间要不要空格:两边都是宽字符才贴着写,否则空一格(「端到端 phonefold」)。 */
function joinParts(parts: readonly string[]): string {
  let out = ''
  for (const p of parts) {
    if (!p) continue
    if (!out) {
      out = p
      continue
    }
    const prev = [...out]
    const tight = charWidth(prev[prev.length - 1]) === 2 && charWidth([...p][0]) === 2
    out += tight ? p : ` ${p}`
  }
  return out
}

export interface GlossaryResult {
  /** 拼出来的名字。一个词都没命中时是 '' —— 那时候原名比"原名换个顺序"强。 */
  label: string
  /** 有没有词没查到。第 3 级要不要为这条命令花钱,只看它。 */
  hasUnknown: boolean
}

/**
 * 词表合成。**未命中的词原样保留**(`e2e:phonefold` -> 「端到端 phonefold」),
 * 一个都没命中就返回空 label,让调用方回落到原名。
 */
export function glossary(name: string): GlossaryResult {
  const tokens = tokenize(name)
  if (tokens.length === 0) return { label: '', hasUnknown: true }
  const quals: string[] = []
  const acts: string[] = []
  let matched = 0
  let unknown = false
  for (const t of tokens) {
    const q = QUALIFIER[t]
    if (q) {
      quals.push(q)
      matched += 1
      continue
    }
    const a = ACTION[t]
    if (a) {
      acts.push(a)
      matched += 1
      continue
    }
    acts.push(t) // 不认识就原样留着,别瞎猜
    unknown = true
  }
  if (matched === 0) return { label: '', hasUnknown: true }
  return { label: clampLabel(joinParts([...quals, ...acts])), hasUnknown: unknown }
}

/** 第 4 级的成品名(空 = 这一级给不出)。 */
export function glossaryLabel(name: string): string {
  return glossary(name).label
}

// ── 第 3 级的形状守卫 ─────────────────────────────────────────────────────────

/**
 * 模型写的名字是**不可信文本**,会落盘、会画在按钮上。单行、无控制字符、不超上限;
 * 超长的当"它写了一句话而不是一个名字"整条丢掉 —— 截一句话得到的是半句话,不是名字。
 */
export function cleanAutoLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let s = ''
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0
    s += cp < 0x20 || cp === 0x7f ? ' ' : ch // 控制字符按码点剔,不写字面量转义
  }
  s = s.replace(/\s+/g, ' ').trim()
  if (!s || displayWidth(s) > MAX_LABEL_UNITS) return ''
  return s
}

// ── 五级解析 ──────────────────────────────────────────────────────────────────

export interface LabelInput {
  /** `overrides[id].label` —— 用户手改的。有值就赢。 */
  userLabel?: string | undefined
  /** `autoLabels[id]` —— 第 3 级的缓存。 */
  autoLabel?: string | undefined
}

/**
 * 一条命令最终显示什么名字。
 *
 * ⚠️ 顺序里 `doc` 在 `autoLabel` **之前**:作者后来给 Makefile 补了一句 `##` 说明,那是比
 * 一份缓存下来的模型猜测更强的信号,应该立刻生效。而用户手改的在最前,谁都盖不过它。
 */
export function labelFor(cmd: Pick<DiscoveredCommand, 'name' | 'doc'>, input: LabelInput = {}): string {
  const user = (input.userLabel ?? '').trim()
  if (user) return user
  const fromDoc = docLabel(cmd.doc)
  if (fromDoc) return fromDoc
  const auto = cleanAutoLabel(input.autoLabel)
  if (auto) return auto
  const fromGlossary = glossaryLabel(cmd.name)
  if (fromGlossary) return fromGlossary
  return cmd.name
}

// ── 撞名消歧 ──────────────────────────────────────────────────────────────────

/**
 * 两颗按钮显示同一个名字 —— 在 functree 上**真实发生**,而且撞的正好是最危险的那一对:
 *
 *   ## deploy    : 部署线上机(web-prod-01) 的 后端+agent
 *   ## deploy-fe : 部署线上机(web-prod-01) 的 前端
 *
 * 两条说明的第一小句一模一样,区别在**末尾**(后端+agent / 前端),所以"多截一点头部"救不了。
 * 撞了就把原名缀上:「部署线上机 (deploy)」「部署线上机 (deploy-fe)」。
 *
 * ⚠️ 缀上去的这一段**不参与 clampLabel** —— 它存在的唯一理由就是区分,截掉它等于没做。
 * 条上放不下由 CSS 省略,而 tooltip 里是完整的。
 *
 * ⚠️ 用户手改过的名字**不改**(但仍参与撞名判定):他既然亲手起了这个名字,我们没有资格
 * 往后面缀东西;要消歧的是自动那一边。
 */
export function dedupeLabels(
  items: readonly { id: string; name: string; label: string; locked?: boolean }[]
): Map<string, string> {
  const groups = new Map<string, typeof items>()
  for (const it of items) {
    const g = groups.get(it.label)
    groups.set(it.label, g ? [...g, it] : [it])
  }
  const out = new Map<string, string>()
  for (const [label, group] of groups) {
    for (const it of group) {
      out.set(it.id, group.length > 1 && !it.locked ? `${label} (${it.name})` : it.label)
    }
  }
  return out
}

/** 这条名字是不是用户自己钉死的(UI 上那枚小锁 + 「恢复自动命名」是否可点)。 */
export function isLabelLocked(input: LabelInput = {}): boolean {
  return (input.userLabel ?? '').trim().length > 0
}

/**
 * 要不要为这条命令去问模型(第 3 级)。**确定性的**,不是"看着不好就问":
 * 用户改过 / 作者写了说明 / 词表全命中 —— 三者之一成立就不问。
 *
 *   package:install -> 两词全命中 -> 不问
 *   e2e:phonefold   -> phonefold 没命中 -> 问
 *   make deploy     -> 有 ## 说明 -> 不问
 */
export function needsAutoLabel(cmd: Pick<DiscoveredCommand, 'name' | 'doc'>, input: LabelInput = {}): boolean {
  if (isLabelLocked(input)) return false
  if (docLabel(cmd.doc)) return false
  return glossary(cmd.name).hasUnknown
}
