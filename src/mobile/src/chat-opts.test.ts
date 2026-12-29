// 档位胶囊和那张面板 —— 纯函数那一半。
//
// 这里钉的四件事,坏了都不会报错:
//  ① 模型单子取不到时**退回内置那份**,不是一张空单子(空单子读作"这个账号没有模型可选");
//  ② 「不指定模型」那一行永远在(它的 id 是**空串** —— 换过模型之后没有它就回不去了);
//  ③ 会花钱的两档要看得出来(和电脑端同一个判据);
//  ④ 面板里三节都在,而且当前那一项标着 —— 面板一展开就把胶囊盖住了,不在面板里说"现在是哪档"
//    就没有第二处说得清。

import { describe, it, expect } from 'vitest'
import { EFFORT_CHOICES, MODE_CHOICES } from '@shared/agent-choices'
import { effortName, modelName, modelRows, modeName, optsMenuHtml, optsPillHtml, optsPillLabel } from './chat-opts'
import type { ChatOptions } from '@shared/remote'

const OPTS: ChatOptions = { model: 'claude-opus-5', effort: 'high', mode: 'edit' }
const MODELS = [
  { id: '', name: 'Default (recommended)', desc: '默认' },
  { id: 'claude-opus-5', name: 'Opus', desc: '最强' }
]

describe('模型单子', () => {
  // ★ null = 电脑那边一段活会话都没有,问不出来 —— 那不是"没有模型"。
  it('拿不到 / 空的 ⇒ 退回内置那份,不是空单子', () => {
    for (const bad of [null, undefined, []]) {
      const rows = modelRows(bad)
      expect(rows.length).toBeGreaterThan(1)
      expect(rows[0]!.id).toBe('')
    }
  })

  // ★ 服务端把默认那一行叫 `default`,界面上它的 id 是空串 —— 两边对不上的话
  //   「不指定模型」会变成一个选不中的行(勾永远不落在它上面)。
  it('服务端的 default 归一成空串', () => {
    const rows = modelRows([{ id: 'default', name: 'Default (recommended)', desc: 'Best for daily use' }])
    expect(rows[0]!.id).toBe('')
  })

  // ★ 2026-08-30:没有 `resolvedModel` 时**不瞎猜**是哪个模型——以前无条件套 Opus 的中文说明,
  //   现在只有真查得到解析结果才换文案,查不到就原样留着(不编一个"看起来对"的答案)。
  it('查不到 resolvedModel(单子里只有它自己)⇒ 说明原样留着,不瞎猜 Opus', () => {
    const rows = modelRows([{ id: 'default', name: 'Default (recommended)', desc: 'Best for daily use' }])
    expect(rows[0]!.desc).toBe('Best for daily use')
  })

  // ★ 2026-10-23 定的线:真单子**一个字都不改写**(`localizeModel` / `resolveDefaultRow` /
  //   `applyConfiguredDefault` 三层全删了,理由见 `@shared/agent-choices` 文件头)。这一组
  //   原先钉的是"「默认」那一行借谁的名字"、"配置的答案该不该盖掉 SDK 的答案",现在没有
  //   这回事了 —— 改成正面钉死"SDK 说什么就是什么",漂回去当场红。
  it('★ 名字和说明原样透传,包括 Default (recommended) 和同族两行各自的说明', () => {
    const rows = modelRows([
      { id: 'default', name: 'Default (recommended)', desc: 'Best for daily use', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'opus[1m]', name: 'Opus (1M context)', desc: 'Opus 5 with 1M context', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'opus', name: 'Opus 5.5', desc: 'Best for everyday, complex tasks' }
    ])
    expect(rows[0]!.id).toBe('')
    expect(rows[0]!.name).toBe('Default (recommended)')
    expect(rows[0]!.desc).toBe('Best for daily use')
    expect(rows.map((m) => m.desc)).toEqual([
      'Best for daily use',
      'Opus 5 with 1M context',
      'Best for everyday, complex tasks'
    ])
  })

  it('单子里没有「不指定模型」时补上去(不然换过模型就回不去了)', () => {
    const rows = modelRows([{ id: 'claude-haiku-4-5-20251001', name: 'Haiku', desc: '' }])
    expect(rows.map((m) => m.id)).toContain('')
  })

  // ★ 认不出的 id 原样显示 —— 那时你至少知道自己开着什么(而不是被显示成默认档)。
  it('认不出的模型 id 原样显示', () => {
    expect(modelName('claude-opus-5', MODELS)).toBe('Opus')
    expect(modelName('某个新模型', MODELS)).toBe('某个新模型')
    expect(modelName('', MODELS)).toBe('Default (recommended)')
  })

  // ★ 2026-09-01 用户实测抓到:ChatOptions 记的是 FALLBACK_MODELS 的 canonical id
  // (claude-opus-5),但服务端换成活单子之后用的是 SDK 自己的 alias(opus[1m])——两边不是
  // 同一个命名空间,直接查会落到"某个新模型"那条分支、把 id 原样显示。桌面 picker 同一个坑,
  // 同一份修法。这条活单子的行没有 resolvedModel 字段,走的是 guessModelChoice 那层文字
  // 启发式兜底(下一条测的是更准的 findModelChoice 那一层)。
  it('★ 单子换成活单子的 alias 命名空间、且没有 resolvedModel 字段时,靠文字启发式认出族名', () => {
    const liveModels = [{ id: 'opus[1m]', name: 'Opus (1M context)', desc: 'anything' }]
    expect(modelName('claude-opus-5', liveModels)).toBe('Opus')
  })

  // ★ 2026-09-01 用户追问:应该是"真的知道"而不是"猜出来的"——活单子那一行如果带着 SDK
  // 自己报的 resolvedModel(dev-02 真账号实测过,alias 行也有这个字段),就该借这一行**真实**
  // 的账号目录说明,不是 guessModelChoice 那句现成的通用文案。
  it('★ 活单子带 resolvedModel 时,借的是这一行真实的账号目录名字/说明,不是通用文案', () => {
    const liveModels = [{ id: 'opus[1m]', name: '账号目录里真实的名字', desc: '账号目录里真实的说明', resolvedModel: 'claude-opus-5[1m]' }]
    expect(modelName('claude-opus-5', liveModels)).toBe('账号目录里真实的名字')
  })
})

describe('胶囊', () => {
  it('三段都在:模型 · 用心程度 · 编辑模式', () => {
    const html = optsPillHtml(OPTS, MODELS)
    expect(html).toContain('Opus')
    expect(html).toContain('仔细')
    expect(html).toContain('放手做')
  })

  // ★ 屏幕上是三段缩写,读出来要是一句完整的话(胶囊只有 11.5px 高,VoiceOver 是它的另一半)。
  it('无障碍标签是一句完整的话', () => {
    const label = optsPillLabel(OPTS, MODELS)
    expect(label).toContain('模型 Opus')
    expect(label).toContain('用心程度 仔细')
    expect(label).toContain('编辑模式 放手做')
  })

  // ★ 会花钱的两档:不看面板也得知道自己开着(和电脑端 HOT_EFFORTS 同一个判据)。
  it('尽力/极致转金,别的档不', () => {
    expect(optsPillHtml({ ...OPTS, effort: 'max' }, MODELS)).toContain('is-hot')
    expect(optsPillHtml({ ...OPTS, effort: 'ultracode' }, MODELS)).toContain('is-hot')
    expect(optsPillHtml({ ...OPTS, effort: 'low' }, MODELS)).not.toContain('is-hot')
  })

  it('档位名走家常话那一档', () => {
    expect(effortName({ ...OPTS, effort: 'ultracode' })).toBe('极致')
    expect(modeName({ ...OPTS, mode: 'plan' })).toBe('先给方案')
  })
})

describe('面板', () => {
  const html = optsMenuHtml(OPTS, MODELS)

  it('三节都在,每一节的每一项都点得到', () => {
    expect(html).toContain('data-optmodel=""') // 「不指定模型」那一行(空串是合法 id)
    expect(html).toContain('data-optmodel="claude-opus-5"')
    for (const e of EFFORT_CHOICES) expect(html).toContain(`data-opteffort="${e.id}"`)
    for (const m of MODE_CHOICES) expect(html).toContain(`data-optmode="${m.id}"`)
  })

  // ★ 面板一展开就把胶囊盖住了 —— 不在面板里标出当前档,就没有第二处说得清。
  it('当前那一项标着(三节各一处)', () => {
    expect(html).toMatch(/data-optmodel="claude-opus-5"[\s\S]{0,80}✓/)
    expect(html).toContain('class="opts__chip is-on"')
    expect(html).toMatch(/data-optmode="edit"[\s\S]{0,80}✓/)
  })

  // ★ 主行是家常话、第二行是解释 —— 「放手做」和"自动修改文件,不逐一询问"说的是同一件事,
  //   而后者才回答"到底会发生什么"。
  it('模式那一节把"会发生什么"也说出来', () => {
    expect(html).toContain('放手做')
    expect(html).toContain('我直接帮你改')
  })

  // ★ 改成「放手做」/「智能」之后她会少问你 —— 这句是那条护栏的说明,不能省。
  it('底下那句说清"只影响这一段"和"该问的还会问"', () => {
    expect(html).toContain('只影响这一段对话')
    expect(html).toContain('照旧会问你')
  })

  it('模型名和说明都过转义(它们来自服务端)', () => {
    const evil = optsMenuHtml(OPTS, [{ id: 'x', name: '<img src=x>', desc: '"坏"' }])
    expect(evil).not.toContain('<img')
    expect(evil).toContain('&lt;img')
  })
})
