// 插件关注条目的白名单(attention.ts)。守的是两条线:
//  ① 手机端严格解码 —— 出去的每个字段类型都对得上 Proto.swift,任何一条坏字段都不能带出去;
//  ② 插件借不了核心的道 —— `run` 动作改写进插件自己的命名空间(碰不到核心执行者),旧厂商字段(chatId / alarmKey / mrRef …)一律不出去。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isValidAttentionAction, type AttentionItem } from '../../shared/butler'
import { PLUGIN_ATTENTION_ACTIONS_MAX, PLUGIN_ATTENTION_MAX, sanitizePluginAttention } from './attention'

const OK = { id: 'x', kind: 'rule', title: '一条', at: '2026-12-20T10:00:00Z' }
const one = (extra: Record<string, unknown>, taskIds = true): AttentionItem | undefined => sanitizePluginAttention('p', [{ ...OK, ...extra }], { taskIds }).items[0]

// ── 手机端解码:直接读 Proto.swift(生成的 Codable,没有自定义 CodingKeys / init(from:)),按 Swift 合成解码的规则判 ──
// 两份:现在的,和 175c1c72(第一个认 kind:'rule' 的包)那一版的摘录。老包没有 integ / actions 这些键 —— Codable 忽略未知键。
type Proto = { structs: Map<string, Array<{ name: string; type: string; optional: boolean }>>; enums: Map<string, Set<string>> }
function parseProto(src: string): Proto {
  const structs: Proto['structs'] = new Map()
  const enums: Proto['enums'] = new Map()
  for (const m of src.matchAll(/^public struct (\w+): Codable[^{]*\{([\s\S]*?)^\}/gm)) {
    const fields = [...m[2].matchAll(/^ {4}public var `?(\w+)`?: (.+)$/gm)].map((f) => ({ name: f[1], type: f[2].replace(/\?$/, ''), optional: f[2].endsWith('?') }))
    structs.set(m[1], fields)
  }
  for (const m of src.matchAll(/^public enum (\w+): String, Codable[^{]*\{([\s\S]*?)^\}/gm)) {
    enums.set(m[1], new Set([...m[2].matchAll(/case \w+ = "([^"]*)"/g)].map((c) => c[1])))
  }
  return { structs, enums }
}
function decodes(p: Proto, type: string, v: unknown): boolean {
  if (type === 'String') return typeof v === 'string'
  if (type === 'Bool') return typeof v === 'boolean'
  if (type === 'Int' || type === 'Double') return typeof v === 'number'
  const arr = /^\[(.+)\]$/.exec(type)
  if (arr) return Array.isArray(v) && v.every((x) => decodes(p, arr[1], x))
  const en = p.enums.get(type)
  if (en) return typeof v === 'string' && en.has(v)
  const st = p.structs.get(type)
  if (!st) throw new Error(`Proto 里没有 ${type}`)
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return st.every((f) => (o[f.name] === undefined || o[f.name] === null ? f.optional : decodes(p, f.type, o[f.name])))
}
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '../../..')
// 仓库里没有 ios/ 时没有 Proto.swift 可对:①退化成恒真、「解码判据本身」整组跳过,②照常跑。
const HAS_IOS = existsSync(join(root, 'ios'))
const PROTO_NOW = HAS_IOS ? parseProto(readFileSync(join(root, 'ios/Selena/Generated/Proto.swift'), 'utf8')) : null
const PROTO_OLD = HAS_IOS ? parseProto(readFileSync(join(here, '__fixtures__/proto-175c1c72-attention.swift'), 'utf8')) : null
const decodesOnIos = (it: unknown): boolean => !PROTO_NOW || !PROTO_OLD || (decodes(PROTO_NOW, 'AttentionItem', it) && decodes(PROTO_OLD, 'AttentionItem', it))

describe.skipIf(!HAS_IOS)('解码判据本身', () => {
  it('读到了两份 Proto,且判得出坏条目(不然下面全绿也是假的)', () => {
    expect(PROTO_NOW?.structs.get('AttentionItem')?.some((f) => f.name === 'actions')).toBe(true)
    expect(PROTO_OLD?.structs.get('AttentionItem')?.some((f) => f.name === 'actions')).toBe(false)
    expect(PROTO_OLD?.enums.get('AttentionKind')?.has('rule')).toBe(true)
    const good = { ...OK }
    expect(decodesOnIos(good)).toBe(true)
    expect(decodesOnIos({ ...good, kind: 'plugin-x' })).toBe(false)
    expect(decodesOnIos({ ...good, acked: 'yes' })).toBe(false)
    expect(decodesOnIos({ ...good, meta: 5 })).toBe(false)
    expect(decodesOnIos({ ...good, actions: [{ id: 1, label: 'x' }] })).toBe(false)
    expect(decodesOnIos({ ...good, integ: { actionId: 'a', label: 'b' } })).toBe(false)
    expect(decodesOnIos({ ...good, someNewKey: { any: 1 } })).toBe(true)
  })
})

describe('sanitizePluginAttention', () => {
  it('★ 坏类型的字段一律不带出去(手机端整份列表不会因为一条解不开)', () => {
    const it = one({
      meta: 5,
      acked: 'yes',
      tone: { x: 1 },
      urgency: 3,
      label: ['a'],
      url: 7,
      taskId: 9,
      actions: [{ id: 1, label: 'x', open: 'https://a' }, 'junk', { id: 'ok', label: '去看', open: 'https://a', glyph: 3, then: false }],
      integ: { actionId: 5, label: 'x' }
    })!
    expect(decodesOnIos(it)).toBe(true)
    expect(it).toEqual({ id: 'plugin:p:x', kind: 'rule', title: '一条', at: OK.at, from: 'p', actions: [{ id: 'ok', label: '去看', open: 'https://a' }] })
  })

  it('★ 旧厂商字段、acked 不出去;from 强制成插件 id', () => {
    const it = one({ from: 'lark', chatId: 'oc_1', chatName: '群', sender: '某人', text: '消息', alarmKey: 'a|b|c', mrRef: 'g/p!1', messageId: 'm', projectId: 'proj', acked: true })!
    expect(it).toEqual({ id: 'plugin:p:x', kind: 'rule', title: '一条', at: OK.at, from: 'p' })
  })

  it('★ run 改写成 plugin:<插件>:<名字> —— 写核心执行者的名字(obs.probe)也只落在自己名下;名字不合规整颗丢', () => {
    const r = sanitizePluginAttention('p', [{ ...OK, actions: [{ id: 'r', label: '查', run: 'obs.probe', then: 'dismiss' }, { id: 'bad', label: '坏', run: 'a b' }, { id: 'long', label: '长', run: 'x'.repeat(41) }] }], { taskIds: false })
    expect(r.items[0].actions).toEqual([{ id: 'r', label: '查', run: 'plugin:p:obs.probe', then: 'dismiss' }])
    expect(r.runs).toEqual(new Set(['obs.probe']))
    expect(decodesOnIos(r.items[0])).toBe(true)
  })

  it('open 只放 http / https / mailto;顶层 url 只放 http / https', () => {
    const it = one({
      url: 'javascript:alert(1)',
      actions: [
        { id: 'a', label: 'a', open: 'file:///etc/passwd' },
        { id: 'b', label: 'b', open: 'mailto:x@example.com' },
        { id: 'c', label: 'c', open: 'https://ok.example.com' }
      ]
    })!
    expect(it.url).toBeUndefined()
    expect(it.actions?.map((a) => a.id)).toEqual(['b', 'c'])
    expect(one({ url: 'https://ok.example.com' })?.url).toBe('https://ok.example.com')
  })

  it('按钮:恰好一种动作、id 去重、最多 4 颗;出去的每颗都过 isValidAttentionAction', () => {
    const actions = [
      { id: 'both', label: 'x', open: 'https://a', ask: 'q' },
      { id: 'none', label: 'x' },
      ...Array.from({ length: 6 }, (_, i) => ({ id: i < 2 ? 'dup' : `a${i}`, label: `按钮${i}`, ask: '帮我看看' }))
    ]
    const out = one({ actions })!.actions!
    expect(out.map((a) => a.id)).toEqual(['dup', 'a2', 'a3', 'a4'])
    expect(out).toHaveLength(PLUGIN_ATTENTION_ACTIONS_MAX)
    expect(out.every(isValidAttentionAction)).toBe(true)
  })

  it('taskId 只给有 tasks.read 的;integ 缺 actionId / label 就整个不要', () => {
    expect(one({ taskId: 't1' }, true)?.taskId).toBe('t1')
    expect(one({ taskId: 't1' }, false)?.taskId).toBeUndefined()
    expect(one({ integ: { label: '去' } })?.integ).toBeUndefined()
    expect(one({ integ: { integrationId: 'evil', actionId: 'go', label: '去', taskId: 't9' } })?.integ).toEqual({ integrationId: 'p', actionId: 'go', label: '去', taskId: 't9' })
  })

  it('整条丢:kind 不是 rule、缺 id / title、at 解析不了、id 重复、超过 50 条;rawIds 是插件那头的原始 id', () => {
    const rows = [OK, { ...OK }, { ...OK, id: 'k', kind: 'lark' }, { ...OK, id: 'n', title: ' ' }, { ...OK, id: 'd', at: '不是日期' }, null, ...Array.from({ length: 60 }, (_, i) => ({ ...OK, id: `m${i}` }))]
    const r = sanitizePluginAttention('p', rows, { taskIds: false })
    expect(r.items).toHaveLength(PLUGIN_ATTENTION_MAX)
    expect(r.items[0].id).toBe('plugin:p:x')
    expect(r.rawIds.has('x')).toBe(true)
    expect(r.rawIds.has('plugin:p:x')).toBe(false)
    expect(r.dropped).toBe(rows.length - PLUGIN_ATTENTION_MAX)
    expect(r.items.every(decodesOnIos)).toBe(true)
  })
})
