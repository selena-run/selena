/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// **草稿纸工具菜单** —— 选中一段文字、呼出菜单、原地替换成算完的结果。
//
// 这是纯函数层:每个工具吃一段字符串,吐一个 { ok, value } 或 { ok, error }。UI(scratch.tsx)
// 只管「选区在哪、替换回哪」,算法本身跟 DOM、跟 React 都不沾边 —— 这样单测不用起一个组件。
//
// ⚠️ 「不是合法输入」永远是 `ok:false` 带一句能读的理由,不是抛异常、也不是悄悄把原文原样
// 放回去 —— 后者最坏:用户会以为工具跑了,其实什么都没发生(本仓在别处也反复强调这条,
// 见 scratch.tsx 的 saveJunk 那句「存了但其实没存是最坏的失效」)。

import { calc } from './emacs/arith'
import { prettyJson } from './emacs/line-ops'

export interface ScratchToolResult {
  ok: boolean
  /** ok 为 true 时才有意义 —— 替换回选区的新文字。`kind:'view'` 的工具不用这个字段。 */
  value?: string
  /** ok 为 false 时才有意义 —— 说给用户听的一句话,回显区直接念它。 */
  error?: string
  /**
   * 只给 `kind:'view'` 的工具用 —— 解析出来的结构化数据,渲染成一块只读的树,不碰选区文字。
   * 「看一眼这段 JSON 长什么样」跟「把这段文字变成别的文字」是两件事:前者不该动选区,
   * 后者才该替换 —— 硬塞进 `value`(比如吐一段缩进文本假装是"树")两头都不像。
   */
  view?: unknown
}

export interface ScratchTool {
  id: string
  /** 菜单里的分组标题,同组的挨着排。 */
  group: string
  label: string
  /**
   * 默认 `'transform'`:吃一段文字、吐一段文字,原地替换选区(菜单里绝大多数工具是这种)。
   * `'view'`:只读展示,选区原样留着 —— 目前只有「JSON 可视化」这一条。
   */
  kind?: 'transform' | 'view'
  /**
   * 菜单「按选中内容动态过滤」用的轻量判断(scratch.tsx 呼出菜单那一刻跑一遍,给每条工具
   * 问一句"这段选区像不像你要的输入")。**不传就是"万能"**:没有结构性前提的工具(大小写、
   * 编码、哈希……随便什么字符串都能跑)恒当作适用,别费劲写一条永远返回 true 的判断。
   *
   * ⚠️ 这不是 `run` 的预演,是它的**便宜、同步、无副作用**的简化版——`run` 允许失败并说明
   * 原因(哈希要 await Web Crypto、`ip-lookup` 要发一趟网络请求),`canApply` 只回答"值不值得
   * 试",不承担"到底对不对"的责任,更不能替 `run` 打网络请求或做重活。判断过宽(工具其实
   * 不适用却被判进来)是可接受的错误 —— 用户按下去照样会看见 `run` 那句失败原因;判断过窄
   * (工具明明适用却被藏起来)才是真正要避免的错误,所以每条都往"宁可多显示"那边偏。
   */
  canApply?: (input: string) => boolean
  /**
   * 大多数工具是纯同步的字符串变换,但哈希那两条要用 Web Crypto(SHA-256)—— 那是异步 API。
   * 与其为两条命令单独开一条"异步工具"的岔路,不如让签名本来就允许两种,调用方一律 `await`
   * (await 一个不是 Promise 的值等于立刻拿到它,同步工具不多付一丁点看得见的代价)。
   */
  run: (input: string) => ScratchToolResult | Promise<ScratchToolResult>
}

function ok(value: string): ScratchToolResult {
  return { ok: true, value }
}
function fail(error: string): ScratchToolResult {
  return { ok: false, error }
}
function viewOk(view: unknown): ScratchToolResult {
  return { ok: true, view }
}

// ── JSON ──────────────────────────────────────────────────────────────────────

/** JSON.parse 成不成功 —— 格式化/压缩/可视化/转 YAML 这几条的 canApply 共用同一句判断。 */
function isValidJson(input: string): boolean {
  try {
    JSON.parse(input)
    return true
  } catch {
    return false
  }
}

function formatJson(input: string): ScratchToolResult {
  try {
    return ok(prettyJson(input))
  } catch (e) {
    return fail(`不是合法 JSON —— ${(e as Error).message}`)
  }
}

function minifyJson(input: string): ScratchToolResult {
  try {
    return ok(JSON.stringify(JSON.parse(input)))
  } catch (e) {
    return fail(`不是合法 JSON —— ${(e as Error).message}`)
  }
}

/** 把选中的这段文字变成一个 JSON 字符串字面量(带引号、转义) —— 塞进别的 JSON 里当值用。 */
function escapeJsonString(input: string): ScratchToolResult {
  return ok(JSON.stringify(input))
}

/** 解出来是不是一个 JSON 字符串字面量(不只是"合法 JSON",还得解出来的类型是 string)。 */
function isJsonStringLiteral(input: string): boolean {
  try {
    return typeof JSON.parse(input) === 'string'
  } catch {
    return false
  }
}

/** 反过来:选中的是一个 `"带转义的字符串"`,还原成原文。 */
function unescapeJsonString(input: string): ScratchToolResult {
  try {
    const parsed: unknown = JSON.parse(input)
    if (typeof parsed !== 'string') return fail('这解出来不是一个字符串')
    return ok(parsed)
  } catch (e) {
    return fail(`解不出来 —— ${(e as Error).message}`)
  }
}

/** 「可视化」是 `kind:'view'`,不替换选区 —— 解析结果直接交给 scratch.tsx 渲染一块只读树。 */
function jsonVisualize(input: string): ScratchToolResult {
  try {
    return viewOk(JSON.parse(input))
  } catch (e) {
    return fail(`不是合法 JSON —— ${(e as Error).message}`)
  }
}

// ── JSON ⇄ YAML ───────────────────────────────────────────────────────────────
//
// 手写一份**够用但不是全量规格**的 YAML 读写:块级映射/序列、纯量(字符串/数字/布尔/null)、
// 单双引号字符串、`- key: value` 这种"序列项内联第一个键"的写法(k8s / docker-compose 里
// 最常见的形状)。**不支持**:块标量(`|`/`>`)、流式集合(`[...]`/`{...}`)、锚点引用
// (`&`/`*`)、多文档(遇到 `---`/`...` 直接跳过那一行,只当第一份文档处理)——
// 这些在"随手贴一段配置转个格式"这个场景里极少见,真遇到了 `yamlToJson` 会报错而不是
// 悄悄解错,不会假装成功。

function yamlNeedsQuote(s: string): boolean {
  if (s === '') return true
  if (/^\s|\s$/.test(s)) return true
  if (/^(true|false|null|~|yes|no)$/i.test(s)) return true
  if (/^-?\d+(\.\d+)?$/.test(s)) return true
  if (/[:#{}[\],&*!|>'"%@`]/.test(s)) return true
  return false
}

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  if (typeof v === 'string') return yamlNeedsQuote(v) ? JSON.stringify(v) : v
  // 兜底:理论上 JSON.parse 的结果不会再有别的类型。
  return JSON.stringify(v)
}

function yamlKey(k: string): string {
  return yamlNeedsQuote(k) ? JSON.stringify(k) : k
}

function isNonEmptyContainer(v: unknown): v is object {
  if (v === null || typeof v !== 'object') return false
  return Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0
}

function yamlLines(value: unknown, indent: number): string[] {
  const pad = '  '.repeat(indent)
  if (Array.isArray(value)) {
    if (!value.length) return [`${pad}[]`]
    const out: string[] = []
    for (const item of value) {
      if (isNonEmptyContainer(item)) {
        const sub = yamlLines(item, indent + 1)
        // 子块的第一行紧跟在 `- ` 后面(去掉它自己的缩进),其余行照常缩进 —— 这就是
        // "序列项内联第一个键"那个写法的产出侧(读侧见下面 parseSeq 的对称处理)。
        out.push(`${pad}- ${sub[0].trimStart()}`)
        out.push(...sub.slice(1))
      } else {
        out.push(`${pad}- ${yamlScalar(item)}`)
      }
    }
    return out
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (!entries.length) return [`${pad}{}`]
    const out: string[] = []
    for (const [k, v] of entries) {
      if (isNonEmptyContainer(v)) {
        out.push(`${pad}${yamlKey(k)}:`)
        out.push(...yamlLines(v, indent + 1))
      } else {
        out.push(`${pad}${yamlKey(k)}: ${yamlScalar(v)}`)
      }
    }
    return out
  }
  return [`${pad}${yamlScalar(value)}`]
}

function jsonToYaml(input: string): ScratchToolResult {
  let data: unknown
  try {
    data = JSON.parse(input)
  } catch (e) {
    return fail(`不是合法 JSON —— ${(e as Error).message}`)
  }
  return ok(yamlLines(data, 0).join('\n'))
}

interface YLine {
  type: 'dash' | 'plain'
  /** 这一行"该对齐哪一层"的缩进 —— dash 行存的是 `-` 本身的位置,不是内联内容之后的位置。 */
  indent: number
  /** `type:'plain'` 时的整行内容(比如 `"key: value"`)。 */
  content: string
  /** `type:'dash'` 时,`-` 后面的内容;`null` 表示这一行光一个 `-`(值在更深缩进的后续行里)。 */
  inline: string | null
  /** `inline!==null` 时,内联内容"应该被当成从这个缩进开始"的虚拟层级(供续行对齐)。 */
  innerIndent: number
}

/** 把原始文本拆成"有效行"(去掉空行/整行注释/文档分隔符),顺带量出每行的缩进层级。 */
function classifyYaml(input: string): YLine[] {
  const out: YLine[] = []
  for (const raw of input.split('\n')) {
    if (raw.includes('\t')) throw new Error('YAML 不支持 Tab 缩进,换成空格')
    let indent = 0
    while (indent < raw.length && raw[indent] === ' ') indent += 1
    const content = raw.slice(indent).replace(/\s+$/, '')
    if (content === '' || content.startsWith('#')) continue
    if (content === '---' || content === '...') continue // 只当第一份文档处理,见文件头
    if (content === '-' || content.startsWith('- ')) {
      const after = content.slice(1)
      const strippedInline = after.replace(/^ +/, '')
      const spaces = after.length - strippedInline.length
      if (strippedInline === '') {
        out.push({
          type: 'dash',
          indent,
          content: '',
          inline: null,
          innerIndent: indent
        })
      } else {
        out.push({
          type: 'dash',
          indent,
          content: '',
          inline: strippedInline,
          innerIndent: indent + 1 + Math.max(spaces, 1)
        })
      }
    } else {
      out.push({
        type: 'plain',
        indent,
        content,
        inline: null,
        innerIndent: indent
      })
    }
  }
  return out
}

const YAML_KV_RE = /^([^:]+):(?: (.*))?$/

function yamlParseScalar(raw: string): unknown {
  const s = raw.trim()
  if (s === '' || s === '~' || /^null$/i.test(s)) return null
  if (/^true$/i.test(s)) return true
  if (/^false$/i.test(s)) return false
  // 流式集合本来不支持(见文件头),但空集合是个例外:`yamlLines` 自己就会把一个空数组/
  // 空对象吐成字面的 `[]`/`{}`(见上面 isNonEmptyContainer 的分支)——自己写的输出自己读不
  // 回来会是个更隐蔽的坑:不报错,只是悄悄把 `{}` 解成字符串 `"{}"`,类型全错了却看着像成功了。
  if (s === '[]') return []
  if (s === '{}') return {}
  if (/^"(?:[^"\\]|\\.)*"$/.test(s)) {
    try {
      return JSON.parse(s)
    } catch {
      /* 落到下面当普通字符串处理 */
    }
  }
  if (/^'(?:[^']|'')*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'")
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10)
  if (/^-?\d+\.\d+([eE][+-]?\d+)?$/.test(s)) return Number.parseFloat(s)
  return s
}

/** `indent` 指定的这一层,下一行该是块序列("- ...")还是块映射("key: ...")还是裸标量。 */
function parseYamlBlock(lines: YLine[], i: number, indent: number): [unknown, number] {
  if (i >= lines.length || lines[i].indent !== indent) return [null, i]
  const line = lines[i]
  if (line.type === 'dash') return parseYamlSeq(lines, i, indent)
  if (!YAML_KV_RE.test(line.content)) return [yamlParseScalar(line.content), i + 1]
  return parseYamlMap(lines, i, indent)
}

/** 键行(或 dash 内联的虚拟键行)的值部分:同一行给了值就直接用,否则去更深缩进的后续行找。 */
function parseYamlMapValue(
  lines: YLine[],
  keyLineIdx: number,
  indent: number,
  valueRaw: string | undefined
): [unknown, number] {
  if (valueRaw !== undefined && valueRaw !== '') return [yamlParseScalar(valueRaw), keyLineIdx + 1]
  const nextLine = lines[keyLineIdx + 1]
  if (nextLine && nextLine.indent > indent)
    return parseYamlBlock(lines, keyLineIdx + 1, nextLine.indent)
  return [null, keyLineIdx + 1]
}

function parseYamlMap(
  lines: YLine[],
  i0: number,
  indent: number
): [Record<string, unknown>, number] {
  const obj: Record<string, unknown> = {}
  let i = i0
  while (i < lines.length && lines[i].type === 'plain' && lines[i].indent === indent) {
    const m = YAML_KV_RE.exec(lines[i].content)
    if (!m) break
    const [v, next] = parseYamlMapValue(lines, i, indent, m[2])
    obj[m[1].trim()] = v
    i = next
  }
  return [obj, i]
}

/**
 * `- key: value` 这一行,`key`/`valueRaw` 已经从 dash 行的内联内容里拆出来了 ——
 * 从它的值开始接着解,之后同缩进的续行(不再带 `-`)照常当同一个映射的其余键。
 */
function parseYamlMapFromDash(
  lines: YLine[],
  dashIdx: number,
  indent: number,
  key: string,
  valueRaw: string | undefined
): [Record<string, unknown>, number] {
  const [value, next0] = parseYamlMapValue(lines, dashIdx, indent, valueRaw)
  const obj: Record<string, unknown> = { [key]: value }
  let i = next0
  while (i < lines.length && lines[i].type === 'plain' && lines[i].indent === indent) {
    const m = YAML_KV_RE.exec(lines[i].content)
    if (!m) break
    const [v, next] = parseYamlMapValue(lines, i, indent, m[2])
    obj[m[1].trim()] = v
    i = next
  }
  return [obj, i]
}

function parseYamlSeq(lines: YLine[], i0: number, indent: number): [unknown[], number] {
  const arr: unknown[] = []
  let i = i0
  while (i < lines.length && lines[i].type === 'dash' && lines[i].indent === indent) {
    const line = lines[i]
    if (line.inline === null) {
      const nextLine = lines[i + 1]
      if (nextLine && nextLine.indent > indent) {
        const [child, next] = parseYamlBlock(lines, i + 1, nextLine.indent)
        arr.push(child)
        i = next
      } else {
        arr.push(null)
        i += 1
      }
      continue
    }
    const m = YAML_KV_RE.exec(line.inline)
    if (m) {
      const [obj, next] = parseYamlMapFromDash(lines, i, line.innerIndent, m[1].trim(), m[2])
      arr.push(obj)
      i = next
    } else {
      arr.push(yamlParseScalar(line.inline))
      i += 1
    }
  }
  return [arr, i]
}

function parseYamlDoc(input: string): unknown {
  const lines = classifyYaml(input)
  if (!lines.length) return null
  const [value, next] = parseYamlBlock(lines, 0, lines[0].indent)
  if (next < lines.length) {
    throw new Error(`第 ${next + 1} 行的缩进跟前面的结构对不上`)
  }
  return value
}

function yamlToJson(input: string): ScratchToolResult {
  try {
    return ok(JSON.stringify(parseYamlDoc(input), null, 2))
  } catch (e) {
    return fail(`解不出这段 YAML —— ${(e as Error).message}`)
  }
}

// ── 计算 ──────────────────────────────────────────────────────────────────────

/** 菜单里那一眼「像不像算式」。真正拆开来算的是 emacs/arith.ts,认不出的由它说。 */
const MATH_EXPR_RE = /^[\d\s+\-*/%().]+$/

/** ⚠️ `MATH_EXPR_RE` 本身认空白,这里得自己多挡一句纯空白/空选区 —— 否则一段全是空格的选区
 *  会被判成"像数学表达式"。 */
function isMathExpr(input: string): boolean {
  const s = input.trim()
  return s !== '' && MATH_EXPR_RE.test(s)
}

function evalMath(input: string): ScratchToolResult {
  const expr = input.trim()
  if (!expr) return fail('选中的是空的')
  const r = calc(expr)
  return typeof r === 'number' ? ok(String(r)) : fail(r)
}

/**
 * 认十进制整数,或带 `0x` / `0o` / `0b` 前缀的十六/八/二进制,一次性把四种进制都摆出来 ——
 * 不用先问"你想转成哪一种",省一趟来回。
 */
function parseIntAuto(raw: string): number | null {
  const s = raw.trim()
  // ⚠️ `parseInt('-1a', 16)` 本身就认得开头那个 `-`(小括号提示符里也是这个行为)——
  // 挖掉 `0x`/`0o`/`0b` 之后剩下的 `-1a` 直接扔给 parseInt 就是对的,**不需要再乘一次符号**。
  // 之前这里写过 `* (s.startsWith('-') ? -1 : 1)`,那是对已经带符号的结果又取了一次反,
  // 负数会算错(`-0x1a` 会变成 `+26`)—— 现在的写法才是对的,别再加回去。
  if (/^[+-]?\d+$/.test(s)) return Number.parseInt(s, 10)
  if (/^[+-]?0x[0-9a-fA-F]+$/.test(s)) return Number.parseInt(s.replace('0x', ''), 16)
  if (/^[+-]?0o[0-7]+$/.test(s)) return Number.parseInt(s.replace('0o', ''), 8)
  if (/^[+-]?0b[01]+$/.test(s)) return Number.parseInt(s.replace('0b', ''), 2)
  return null
}

function convertBase(input: string): ScratchToolResult {
  const n = parseIntAuto(input)
  if (n === null || !Number.isSafeInteger(n)) {
    return fail('认不出这是几进制的整数(纯十进制,或 0x / 0o / 0b 前缀)')
  }
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  return ok(
    `十进制 ${n} · 十六进制 ${sign}0x${abs.toString(16)} · 八进制 ${sign}0o${abs.toString(8)} · 二进制 ${sign}0b${abs.toString(2)}`
  )
}

// ── 哈希 ──────────────────────────────────────────────────────────────────────

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * RFC 1321 的 MD5,纯 JS 实现 —— Web Crypto 的 SubtleCrypto 不收 MD5(它只认安全散列族),
 * 而运维日常验校验和(老系统吐出来的还是 md5sum)这个场景绕不开它,所以自己写一份。
 *
 * ⚠️ 正确性**全靠下面 scratch-tools.test.ts 里那几条 RFC 1321 官方测试向量钉住**——
 * 这份实现要是哪天被"顺手精简"改坏了,测试会先炸,不会等到有人拿真实校验和来对时才发现。
 */
function md5Hex(input: string): string {
  const rotl = (x: number, c: number): number => (x << c) | (x >>> (32 - c))

  const msg = new TextEncoder().encode(input)
  const bitLen = msg.length * 8
  const padLen = (56 - ((msg.length + 1) % 64) + 64) % 64
  const total = msg.length + 1 + padLen + 8
  const buf = new Uint8Array(total)
  buf.set(msg)
  buf[msg.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(total - 8, bitLen >>> 0, true)
  view.setUint32(total - 4, Math.floor(bitLen / 0x100000000) >>> 0, true)

  const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ]
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ]

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  for (let chunk = 0; chunk < buf.length; chunk += 64) {
    const M: number[] = []
    for (let j = 0; j < 16; j += 1) M[j] = view.getUint32(chunk + j * 4, true)
    let [A, B, C, D] = [a0, b0, c0, d0]
    for (let i = 0; i < 64; i += 1) {
      let f: number
      let g: number
      if (i < 16) {
        f = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        f = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        f = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        f = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      f = (f + A + K[i] + M[g]) >>> 0
      A = D
      D = C
      C = B
      B = (B + rotl(f, S[i])) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out = new Uint8Array(16)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, a0, true)
  outView.setUint32(4, b0, true)
  outView.setUint32(8, c0, true)
  outView.setUint32(12, d0, true)
  return bytesToHex(out)
}

function hashMd5(input: string): ScratchToolResult {
  return ok(md5Hex(input))
}

async function hashSha256(input: string): Promise<ScratchToolResult> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
    return ok(bytesToHex(new Uint8Array(digest)))
  } catch {
    return fail('这个环境算不了 SHA-256(没有 Web Crypto)')
  }
}

// ── 颜色 ──────────────────────────────────────────────────────────────────────

interface Rgb {
  r: number
  g: number
  b: number
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hh = (((h % 360) + 360) % 360) / 360
  const ss = s / 100
  const ll = l / 100
  if (ss === 0) {
    const v = Math.round(ll * 255)
    return { r: v, g: v, b: v }
  }
  const q = ll < 0.5 ? ll * (1 + ss) : ll + ss - ll * ss
  const p = 2 * ll - q
  const hue2rgb = (t0: number): number => {
    let t = t0
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  return {
    r: Math.round(hue2rgb(hh + 1 / 3) * 255),
    g: Math.round(hue2rgb(hh) * 255),
    b: Math.round(hue2rgb(hh - 1 / 3) * 255)
  }
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rr = r / 255
  const gg = g / 255
  const bb = b / 255
  const max = Math.max(rr, gg, bb)
  const min = Math.min(rr, gg, bb)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l: Math.round(l * 100) }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === rr) h = (gg - bb) / d + (gg < bb ? 6 : 0)
  else if (max === gg) h = (bb - rr) / d + 2
  else h = (rr - gg) / d + 4
  return {
    h: Math.round(h * 60),
    s: Math.round(s * 100),
    l: Math.round(l * 100)
  }
}

function parseColor(input: string): Rgb | null {
  const s = input.trim()
  let m = /^#([0-9a-fA-F]{3})$/.exec(s)
  if (m) {
    const [r, g, b] = m[1].split('').map((c) => Number.parseInt(c + c, 16))
    return { r, g, b }
  }
  m = /^#([0-9a-fA-F]{6})$/.exec(s)
  if (m) {
    const hex = m[1]
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16)
    }
  }
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/.exec(s)
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) }
  m =
    /^hsla?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*(?:,\s*[\d.]+\s*)?\)$/.exec(
      s
    )
  if (m) return hslToRgb(Number(m[1]), Number(m[2]), Number(m[3]))
  return null
}

/** 认 #hex / rgb() / hsl() 任一种,一次性把三种表示法都摆出来。 */
function convertColor(input: string): ScratchToolResult {
  const rgb = parseColor(input)
  if (!rgb) return fail('认不出这是什么颜色格式(支持 #hex、rgb()、hsl())')
  const { r, g, b } = rgb
  if (r > 255 || g > 255 || b > 255) return fail('rgb 分量超出了 0-255')
  const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`
  const hsl = rgbToHsl(r, g, b)
  return ok(`${hex} · rgb(${r}, ${g}, ${b}) · hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)`)
}

// ── 编码转换 ──────────────────────────────────────────────────────────────────

function base64Encode(input: string): ScratchToolResult {
  try {
    const bytes = new TextEncoder().encode(input)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return ok(btoa(bin))
  } catch {
    return fail('编码失败')
  }
}

/** 结构像不像 Base64(字符集 + 长度是 4 的倍数)——不实际 `atob`,那是 `run` 的事。 */
function isBase64ish(input: string): boolean {
  const s = input.trim()
  return s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s)
}

function base64Decode(input: string): ScratchToolResult {
  try {
    const bin = atob(input.trim())
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    return ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return fail('不是合法的 Base64(或者解出来不是 UTF-8 文本)')
  }
}

function urlEncode(input: string): ScratchToolResult {
  return ok(encodeURIComponent(input))
}

function urlDecode(input: string): ScratchToolResult {
  try {
    return ok(decodeURIComponent(input))
  } catch {
    return fail('不是合法的 URL 编码')
  }
}

const HTML_ENTITY_ENCODE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

function htmlEntityEncode(input: string): ScratchToolResult {
  return ok(input.replace(/[&<>"']/g, (c) => HTML_ENTITY_ENCODE[c]))
}

/** 具名实体只收最常见的那几个 —— HTML5 表里几百个,贪多不如先把 &#NNN;/&#xHEX; 数字实体接对。 */
const HTML_ENTITY_DECODE: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

function htmlEntityDecode(input: string): ScratchToolResult {
  return ok(
    input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
      if (body[0] === '#') {
        const isHex = body[1] === 'x' || body[1] === 'X'
        const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10)
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole
      }
      return HTML_ENTITY_DECODE[body] ?? whole // 认不出的具名实体原样放回去,不瞎猜
    })
  )
}

/**
 * 非 ASCII(含中文、emoji)转成 `\uXXXX`,ASCII 原样放过 —— .properties / 老 JSON 工具链
 * 常要这种转义。**按 UTF-16 code unit 逐个转**,不按码点:超出 BMP 的字符(比如部分 emoji)
 * 本来就是一对代理项,拆成两个 `\uXXXX` 才是它原本在内存里的样子,解码时原样拼回来就对了。
 */
function unicodeEscapeEncode(input: string): ScratchToolResult {
  let out = ''
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    out += code > 126 ? `\\u${code.toString(16).padStart(4, '0')}` : input[i]
  }
  return ok(out)
}

function unicodeEscapeDecode(input: string): ScratchToolResult {
  return ok(
    input.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    )
  )
}

function hexEncode(input: string): ScratchToolResult {
  return ok(bytesToHex(new TextEncoder().encode(input)))
}

/** 结构像不像十六进制字节串(偶数个 0-9a-f,允许中间有空白分隔)。 */
function isHexish(input: string): boolean {
  const s = input.trim().replace(/\s+/g, '')
  return s.length > 0 && s.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(s)
}

function hexDecode(input: string): ScratchToolResult {
  const s = input.trim().replace(/\s+/g, '')
  if (!/^[0-9a-fA-F]*$/.test(s) || s.length % 2 !== 0) {
    return fail('不是合法的十六进制字节串(得是偶数个 0-9a-f)')
  }
  const bytes = new Uint8Array(s.length / 2)
  for (let i = 0; i < bytes.length; i += 1)
    bytes[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)
  try {
    return ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return fail('解出来的字节不是合法 UTF-8 文本')
  }
}

/**
 * 时间戳 ⇄ 日期,自动认方向:选中的是一串纯数字就当时间戳解(10 位当秒、更长的当毫秒),
 * 否则当日期字符串解,转成毫秒时间戳。两条路都失败就说清楚「两头都认不出来」。
 */
/** 纯数字,或者 `Date` 能认出来的日期字符串 —— 跟 `convertTimestamp` 自己认方向的两条路一致。 */
function isTimestampish(input: string): boolean {
  const s = input.trim()
  if (!s) return false
  if (/^\d+$/.test(s)) return true
  return !Number.isNaN(new Date(s).getTime())
}

function convertTimestamp(input: string): ScratchToolResult {
  const trimmed = input.trim()
  if (/^\d+$/.test(trimmed)) {
    const ms = trimmed.length > 10 ? Number(trimmed) : Number(trimmed) * 1000
    const d = new Date(ms)
    if (Number.isNaN(d.getTime())) return fail('这个数字转不成合法日期')
    return ok(d.toISOString())
  }
  const d = new Date(trimmed)
  if (Number.isNaN(d.getTime())) return fail('认不出这是时间戳还是日期')
  return ok(String(d.getTime()))
}

function base64UrlDecodeToString(seg: string): string {
  const padded = seg.replace(/-/g, '+').replace(/_/g, '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  const bin = atob(padded + pad)
  return new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(bin, (c) => c.charCodeAt(0))
  )
}

/** 只解码 header + payload,**不校验签名**(草稿纸没有密钥,也不该有)——纯粹是看看里面装了什么。 */
function decodeJwt(input: string): ScratchToolResult {
  const parts = input.trim().split('.')
  if (parts.length < 2) return fail('不像 JWT(至少要有 header.payload 两段,用 . 分隔)')
  try {
    const header: unknown = JSON.parse(base64UrlDecodeToString(parts[0]))
    const payload: unknown = JSON.parse(base64UrlDecodeToString(parts[1]))
    return ok(
      `// header(不校验签名)\n${JSON.stringify(header, null, 2)}\n\n// payload\n${JSON.stringify(payload, null, 2)}`
    )
  } catch (e) {
    return fail(`解不出来 —— ${(e as Error).message}`)
  }
}

// ── 文本处理 ──────────────────────────────────────────────────────────────────

/** 按大小写边界 + 非字母数字拆词,给下面三个命名转换共用。 */
function splitWords(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
}

function capitalize(w: string): string {
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
}

function toUpper(input: string): ScratchToolResult {
  return ok(input.toUpperCase())
}
function toLower(input: string): ScratchToolResult {
  return ok(input.toLowerCase())
}
function toCamel(input: string): ScratchToolResult {
  const words = splitWords(input)
  if (!words.length) return fail('选中的是空的')
  return ok(words.map((w, i) => (i === 0 ? w.toLowerCase() : capitalize(w))).join(''))
}
function toSnake(input: string): ScratchToolResult {
  const words = splitWords(input)
  if (!words.length) return fail('选中的是空的')
  return ok(words.map((w) => w.toLowerCase()).join('_'))
}
function toTitle(input: string): ScratchToolResult {
  const words = splitWords(input)
  if (!words.length) return fail('选中的是空的')
  return ok(words.map(capitalize).join(' '))
}

/** 去掉全是空白的行(trim 后为空),保留其余行原样、顺序不变。 */
function stripEmptyLines(input: string): ScratchToolResult {
  return ok(
    input
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .join('\n')
  )
}

/** 保序去重 —— 第一次出现的留下,后面重复的删掉,不排序。 */
function dedupeLines(input: string): ScratchToolResult {
  const seen = new Set<string>()
  const out: string[] = []
  for (const l of input.split('\n')) {
    if (seen.has(l)) continue
    seen.add(l)
    out.push(l)
  }
  return ok(out.join('\n'))
}

function sortLines(input: string): ScratchToolResult {
  return ok(
    input
      .split('\n')
      .sort((a, b) => a.localeCompare(b))
      .join('\n')
  )
}

/** 每行前面加行号,宽度按总行数补齐,免得 9 行变 10 行时对不齐。 */
function numberLines(input: string): ScratchToolResult {
  const lines = input.split('\n')
  const width = String(lines.length).length
  return ok(lines.map((l, i) => `${String(i + 1).padStart(width, ' ')} | ${l}`).join('\n'))
}

// ── 权限(chmod)──────────────────────────────────────────────────────────────

/**
 * 一列 rwx 的第三格既可能是 x,也可能是特殊位(setuid/setgid → s/S,sticky → t/T)—— 三列
 * 的特殊位含义不同,所以每列各自的 onChar/offChar 由调用方传。
 */
function permCol(bits: number, special: boolean, onChar: string, offChar: string): string {
  let s = ''
  s += bits & 4 ? 'r' : '-'
  s += bits & 2 ? 'w' : '-'
  const x = (bits & 1) !== 0
  if (special) s += x ? onChar : offChar
  else s += x ? 'x' : '-'
  return s
}

function chmodDigitsToSymbolic(special: number, u: number, g: number, o: number): string {
  return (
    permCol(u, (special & 4) !== 0, 's', 'S') +
    permCol(g, (special & 2) !== 0, 's', 'S') +
    permCol(o, (special & 1) !== 0, 't', 'T')
  )
}

/** 反过来:9 位符号权限(可能带 `ls -l` 那种第 0 位文件类型字符,凑成 10 位)解回八进制数字。 */
function symbolicToChmodDigits(inputRaw: string): string | null {
  let s = inputRaw.trim()
  if (s.length === 10) s = s.slice(1)
  const m = /^([r-])([w-])([xsS-])([r-])([w-])([xsS-])([r-])([w-])([xtT-])$/.exec(s)
  if (!m) return null
  let special = 0
  const cols = [
    [m[1], m[2], m[3], 4],
    [m[4], m[5], m[6], 2],
    [m[7], m[8], m[9], 1]
  ] as const
  const digits = cols.map(([r, w, x, specialBit]) => {
    let d = 0
    if (r === 'r') d += 4
    if (w === 'w') d += 2
    if (x === 'x') d += 1
    else if (x === 's') {
      d += 1
      special += specialBit
    } else if (x === 'S') special += specialBit
    else if (x === 't') {
      d += 1
      special += specialBit
    } else if (x === 'T') special += specialBit
    return d
  })
  return (special > 0 ? String(special) : '') + digits.join('')
}

/** 三四位八进制数字,或者能被 `symbolicToChmodDigits` 解出来的符号权限。 */
function isChmodish(input: string): boolean {
  const s = input.trim()
  return /^[0-7]{3,4}$/.test(s) || symbolicToChmodDigits(s) !== null
}

/** 自动认方向:三四位八进制数字("755"/"4755")还是符号权限("rwxr-xr-x"/"-rw-r--r--")。 */
function convertChmod(input: string): ScratchToolResult {
  const trimmed = input.trim()
  if (/^[0-7]{3,4}$/.test(trimmed)) {
    const digits = trimmed.padStart(4, '0').split('').map(Number)
    return ok(chmodDigitsToSymbolic(digits[0], digits[1], digits[2], digits[3]))
  }
  const bySymbol = symbolicToChmodDigits(trimmed)
  if (bySymbol !== null) return ok(bySymbol)
  return fail('认不出这是 chmod 数字(如 755)还是符号权限(如 rwxr-xr-x)')
}

// ── 网络(运维向)────────────────────────────────────────────────────────────

function parseIPv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (!m) return null
  const parts = m.slice(1, 5).map(Number)
  if (parts.some((p) => p > 255)) return null
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

function ipv4ToString(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

/** 长得像不像 CIDR(结构判断,八进制段是否超 255 留给 `convertCidr` 自己报错)。 */
function isCidrish(input: string): boolean {
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/.test(input.trim())
}

/** CIDR(如 `192.168.1.10/24`)→ 网络地址 / 广播地址 / 掩码 / 可用主机数。 */
function convertCidr(input: string): ScratchToolResult {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/.exec(input.trim())
  if (!m) return fail('认不出这是 CIDR(比如 192.168.1.0/24)')
  const ip = parseIPv4(m[1])
  const prefix = Number(m[2])
  if (ip === null) return fail('IP 地址里有段超过 255')
  if (prefix < 0 || prefix > 32) return fail('前缀长度得在 0-32 之间')
  const maskNum = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ip & maskNum) >>> 0
  const broadcast = (network | (~maskNum >>> 0)) >>> 0
  const hostBits = 32 - prefix
  const usable = hostBits <= 1 ? 0 : 2 ** hostBits - 2
  return ok(
    `网络地址 ${ipv4ToString(network)} · 广播地址 ${ipv4ToString(broadcast)} · ` +
      `掩码 ${ipv4ToString(maskNum)} · 可用主机 ${usable}`
  )
}

/**
 * IANA/RFC 保留的 IPv4 网段 —— 命中就地判掉,连主进程那趟 IPC 都不用发,更不会去问
 * 第三方服务(ipwho.is)「这是哪」。`[网络地址, 前缀长度, 人话名字]`。
 */
const RESERVED_V4: ReadonlyArray<readonly [string, number, string]> = [
  ['0.0.0.0', 8, '本网络(RFC 791)'],
  ['10.0.0.0', 8, '私有地址(RFC 1918)'],
  ['100.64.0.0', 10, '运营商级 NAT(RFC 6598)'],
  ['127.0.0.0', 8, '回环地址(RFC 1122)'],
  ['169.254.0.0', 16, '链路本地地址(RFC 3927)'],
  ['172.16.0.0', 12, '私有地址(RFC 1918)'],
  ['192.0.0.0', 24, 'IETF 协议保留(RFC 6890)'],
  ['192.0.2.0', 24, '文档示例地址(RFC 5737)'],
  ['192.168.0.0', 16, '私有地址(RFC 1918)'],
  ['198.18.0.0', 15, '基准测试保留(RFC 2544)'],
  ['198.51.100.0', 24, '文档示例地址(RFC 5737)'],
  ['203.0.113.0', 24, '文档示例地址(RFC 5737)'],
  ['224.0.0.0', 4, '组播地址(RFC 5771)'],
  ['255.255.255.255', 32, '广播地址(RFC 919)'],
  ['240.0.0.0', 4, '保留地址(RFC 1112)']
]

/**
 * 命中哪条保留网段就还哪条的人话名字;查不到就是公网地址,回 null。
 * 按前缀长度从长到短试(而不是按表里写的顺序)——`255.255.255.255/32` 本身也落在
 * `240.0.0.0/4` 里面,不排序的话谁写在表前面谁赢,那是个等着被下一次编辑坑一次的陷阱。
 */
function reservedV4Name(ip: number): string | null {
  const byPrefixDesc = [...RESERVED_V4].sort((a, b) => b[1] - a[1])
  for (const [base, prefix, name] of byPrefixDesc) {
    const baseNum = parseIPv4(base)
    if (baseNum === null) continue
    const maskNum = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    if ((ip & maskNum) >>> 0 === (baseNum & maskNum) >>> 0) return name
  }
  return null
}

/**
 * IP 归属查询 —— 唯一联网的草稿工具:私有/保留地址就地判、绝不出机器;
 * 公网地址才会经主进程(渲染层 CSP 是 `connect-src 'self'`,发不出外部请求)问 ipwho.is。
 */
async function ipLookup(input: string): Promise<ScratchToolResult> {
  const trimmed = input.trim()
  const ipNum = parseIPv4(trimmed)
  if (ipNum === null) return fail('认不出这是个 IPv4 地址')
  const reserved = reservedV4Name(ipNum)
  if (reserved !== null) return ok(`${trimmed}:${reserved}(私有/保留地址,没查网络)`)
  if (typeof window === 'undefined' || !window.api?.ipLookup) {
    return fail('这个环境里连不上查询接口(非 Electron 运行时)')
  }
  const r = await window.api.ipLookup.lookup(trimmed)
  return r.ok ? ok(r.value) : fail(r.error)
}

// ── Cron ──────────────────────────────────────────────────────────────────────

/** 单个字段(分/时/日/月/周)解析成命中的数值集合;支持 `*`、列表、区间、步长的任意组合。 */
function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const result = new Set<number>()
  for (const part of field.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
    if (!m) return null
    const [, base, stepRaw] = m
    const step = stepRaw ? Number(stepRaw) : 1
    if (step <= 0) return null
    let lo: number
    let hi: number
    if (base === '*') {
      lo = min
      hi = max
    } else if (base.includes('-')) {
      const [a, b] = base.split('-').map(Number)
      lo = a
      hi = b
    } else {
      lo = hi = Number(base)
    }
    if (lo < min || hi > max || lo > hi) return null
    for (let v = lo; v <= hi; v += step) result.add(v)
  }
  return result.size ? result : null
}

interface CronSpec {
  minutes: Set<number>
  hours: Set<number>
  doms: Set<number>
  months: Set<number>
  dows: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
}

function parseCron(expr: string): CronSpec | null {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [mi, hh, dom, mo, dow] = fields
  const minutes = parseCronField(mi, 0, 59)
  const hours = parseCronField(hh, 0, 23)
  const doms = parseCronField(dom, 1, 31)
  const months = parseCronField(mo, 1, 12)
  const dowsRaw = parseCronField(dow, 0, 7)
  if (!minutes || !hours || !doms || !months || !dowsRaw) return null
  // 0 和 7 在标准 cron 里都是周日,统一成 0,免得漏掉写 `7` 的那种。
  const dows = new Set([...dowsRaw].map((d) => (d === 7 ? 0 : d)))
  return {
    minutes,
    hours,
    doms,
    months,
    dows,
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*'
  }
}

function matchesCron(spec: CronSpec, d: Date): boolean {
  if (!spec.minutes.has(d.getMinutes())) return false
  if (!spec.hours.has(d.getHours())) return false
  if (!spec.months.has(d.getMonth() + 1)) return false
  const domMatch = spec.doms.has(d.getDate())
  const dowMatch = spec.dows.has(d.getDay())
  // 标准 cron 最容易踩的坑:日期和星期**都被限制**时是 OR 不是 AND(只有一边限制时按那边来)。
  if (spec.domRestricted && spec.dowRestricted) return domMatch || dowMatch
  return domMatch && dowMatch
}

/** 独立导出,好让测试注入固定的 `from` —— 真实工具走 cronNext,用的是此刻的墙钟时间。 */
export function nextCronRuns(expr: string, from: Date, count: number): Date[] | null {
  const spec = parseCron(expr)
  if (!spec) return null
  const runs: Date[] = []
  const cur = new Date(from)
  cur.setSeconds(0, 0)
  cur.setMinutes(cur.getMinutes() + 1)
  const maxIterations = 4 * 366 * 24 * 60 // 顶格找 4 年,再找不到就是表达式写错了
  for (let i = 0; i < maxIterations && runs.length < count; i += 1) {
    if (matchesCron(spec, cur)) runs.push(new Date(cur))
    cur.setMinutes(cur.getMinutes() + 1)
  }
  return runs
}

/**
 * 按**本地时区**的挂钟时间显示 —— cron 的分/时字段本来就是本地时间的意思(用户写
 * `0 9 * * 1-5` 指的是他这台机器的 9 点)。⚠️ 别改成 `.toISOString()`:那会把显示结果转去
 * UTC,在 UTC+8 的机器上"9 点"会显示成"1 点",看着像是算错了,其实是显示格式错了。
 */
function formatLocal(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function cronNext(input: string): ScratchToolResult {
  const runs = nextCronRuns(input, new Date(), 5)
  if (!runs) return fail('不是合法的 5 段 cron 表达式(分 时 日 月 周)')
  if (!runs.length) return fail('4 年内都排不到下一次 —— 表达式八成写错了')
  return ok(runs.map(formatLocal).join('\n'))
}

// ── 菜单列表 ──────────────────────────────────────────────────────────────────
//
// 顺序就是菜单里的顺序,同组连排。**⌥M b s 呼出草稿纸、⌘K 选中后呼出这张菜单** ——
// 键位登记在 shared/store.ts 的 CORE_KEYBIND_ACTIONS(`scratch-tools`)。
//
// 默认只显示 `canApply`(见上面 ScratchTool 接口那段)判为"适用"的那些(scratch.tsx 呼出
// 菜单那一刻拿选区问一遍),菜单里有个开关随时能切回全部 37 条 —— 这份数组本身**不因为
// 加了 canApply 就分成"过滤用"和"展示用"两份**,过滤是纯函数一次 filter,顺序/分组不变。

export const SCRATCH_TOOLS: readonly ScratchTool[] = [
  { id: 'json-format', group: 'JSON', label: '格式化', canApply: isValidJson, run: formatJson },
  {
    id: 'json-minify',
    group: 'JSON',
    label: '压缩成一行',
    canApply: isValidJson,
    run: minifyJson
  },
  {
    // 万能:任何字符串都能包一层引号转义,没有"这段不像什么"这回事 —— 不写 canApply。
    id: 'json-escape',
    group: 'JSON',
    label: '转义成字符串',
    run: escapeJsonString
  },
  {
    id: 'json-unescape',
    group: 'JSON',
    label: '反转义还原',
    canApply: isJsonStringLiteral,
    run: unescapeJsonString
  },
  {
    id: 'json-visualize',
    group: 'JSON',
    label: '可视化(展开成树)',
    kind: 'view',
    canApply: isValidJson,
    run: jsonVisualize
  },
  {
    id: 'json-to-yaml',
    group: 'JSON',
    label: '转成 YAML',
    canApply: isValidJson,
    run: jsonToYaml
  },
  {
    // YAML 的纯量语法宽松到"随手一行字"也能解成功(见 yamlParseScalar)——没有一条便宜的
    // 判断能把"不像 YAML"筛出来又不至于连大多数合法输入也一起挡在外面,索性当万能工具。
    id: 'yaml-to-json',
    group: 'JSON',
    label: 'YAML 转回 JSON',
    run: yamlToJson
  },
  { id: 'math-eval', group: '计算', label: '计算表达式', canApply: isMathExpr, run: evalMath },
  {
    id: 'base-convert',
    group: '计算',
    label: '进制互转(十/十六/八/二)',
    canApply: (s) => parseIntAuto(s) !== null,
    run: convertBase
  },
  { id: 'hash-md5', group: '哈希', label: 'MD5', run: hashMd5 },
  { id: 'hash-sha256', group: '哈希', label: 'SHA-256', run: hashSha256 },
  {
    id: 'color-convert',
    group: '颜色',
    label: 'hex / rgb / hsl 互转',
    canApply: (s) => parseColor(s.trim()) !== null,
    run: convertColor
  },
  { id: 'b64-encode', group: '编码', label: 'Base64 编码', run: base64Encode },
  {
    id: 'b64-decode',
    group: '编码',
    label: 'Base64 解码',
    canApply: isBase64ish,
    run: base64Decode
  },
  { id: 'url-encode', group: '编码', label: 'URL 编码', run: urlEncode },
  { id: 'url-decode', group: '编码', label: 'URL 解码', run: urlDecode },
  {
    id: 'html-entity-encode',
    group: '编码',
    label: 'HTML 实体编码',
    run: htmlEntityEncode
  },
  {
    id: 'html-entity-decode',
    group: '编码',
    label: 'HTML 实体解码',
    run: htmlEntityDecode
  },
  {
    id: 'unicode-escape-encode',
    group: '编码',
    label: 'Unicode 转义(\\uXXXX)',
    run: unicodeEscapeEncode
  },
  {
    id: 'unicode-escape-decode',
    group: '编码',
    label: 'Unicode 转义还原',
    run: unicodeEscapeDecode
  },
  { id: 'hex-encode', group: '编码', label: '转十六进制字节', run: hexEncode },
  {
    id: 'hex-decode',
    group: '编码',
    label: '十六进制字节还原',
    canApply: isHexish,
    run: hexDecode
  },
  {
    id: 'timestamp',
    group: '编码',
    label: '时间戳 ⇄ 日期',
    canApply: isTimestampish,
    run: convertTimestamp
  },
  {
    id: 'jwt-decode',
    group: '编码',
    label: 'JWT 解码(不校验签名)',
    canApply: (s) => s.trim().split('.').length >= 2,
    run: decodeJwt
  },
  { id: 'text-upper', group: '文本', label: '转大写', run: toUpper },
  { id: 'text-lower', group: '文本', label: '转小写', run: toLower },
  { id: 'text-camel', group: '文本', label: '驼峰命名', run: toCamel },
  { id: 'text-snake', group: '文本', label: '下划线命名', run: toSnake },
  { id: 'text-title', group: '文本', label: '每词首字母大写', run: toTitle },
  {
    id: 'lines-strip-empty',
    group: '文本',
    label: '去空行',
    run: stripEmptyLines
  },
  {
    id: 'lines-dedupe',
    group: '文本',
    label: '去重复行(保序)',
    run: dedupeLines
  },
  { id: 'lines-sort', group: '文本', label: '按字母排序', run: sortLines },
  { id: 'lines-number', group: '文本', label: '加行号', run: numberLines },
  {
    id: 'chmod-convert',
    group: '权限',
    label: 'chmod 数字 ⇄ 符号',
    canApply: isChmodish,
    run: convertChmod
  },
  {
    id: 'cidr-info',
    group: '网络',
    label: 'CIDR 网段计算',
    canApply: isCidrish,
    run: convertCidr
  },
  {
    id: 'ip-lookup',
    group: '网络',
    label: '归属地查询(联网,第三方服务)',
    canApply: (s) => parseIPv4(s.trim()) !== null,
    run: ipLookup
  },
  {
    id: 'cron-next',
    group: 'Cron',
    label: '下 5 次运行时间',
    canApply: (s) => s.trim().split(/\s+/).length === 5,
    run: cronNext
  }
]
