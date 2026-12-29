// 模型下拉的冷启动兜底缓存(models-cache.ts)。
//
// 这一份坏了的样子**和正常长得一模一样**:界面照样弹出一张单子(退回 `FALLBACK_MODELS`
// 那四行手写的),没有任何报错 —— 2026-10-23 用户报的「新建会话四行、开始会话十二行」
// 就是这个形状。只能靠这里量。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ModelChoice } from '../shared/agent'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import { UNKNOWN_ACCOUNT_KEY, cachedAccountModels, forgetAccountModels, noteAccountModels, _resetModelsCacheMemo } from './models-cache'

const file = (): string => join(userData, 'account-models.json')
const row = (id: string, name: string, desc = '', resolvedModel?: string): ModelChoice => ({
  id,
  name,
  desc,
  ...(resolvedModel ? { resolvedModel } : {})
})
const LIVE: ModelChoice[] = [
  row('default', 'Default (recommended)', 'Best for daily use', 'claude-sonnet-5-5'),
  row('opus', 'Opus 5.5', 'Best for everyday, complex tasks', 'claude-opus-5-5'),
  row('haiku', 'Haiku 5.5', 'Fastest for quick questions', 'claude-haiku-5-5')
]

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'models-cache-'))
  _resetModelsCacheMemo()
})

describe('models-cache', () => {
  it('没记过 → null(≠ 记过一份空的)', () => {
    // 判据就架在这个区别上:只有 null 才退回那四行手写兜底。
    expect(cachedAccountModels('acct-1')).toBeNull()
  })

  it('每个账号各存一份,互不覆盖', () => {
    // 模型名的命名空间属于账号(§3.2b):订阅席位答 `opus`/`opus[1m]`,网关目录里是
    // `tencent/glm-5` 这种。存一份全局的 ⇒ 菜单里列出的模型在这个账号上根本不存在,
    // 选中了会在真发消息那一刻 400。
    noteAccountModels('acct-1', LIVE)
    noteAccountModels('acct-2', [row('tencent/glm-5', 'tencent/glm-5', '上下文 128K')])
    expect(cachedAccountModels('acct-1')).toEqual(LIVE)
    expect(cachedAccountModels('acct-2')).toEqual([row('tencent/glm-5', 'tencent/glm-5', '上下文 128K')])
  })

  it('★ 文案原样存、原样取 —— 这份缓存的全部意义就是"SDK 说了什么"', () => {
    // 存的时候顺手"规范"一下名字(翻译、补说明)就是 2026-10-23 删掉的那层东西又长回来了。
    noteAccountModels('acct-1', LIVE)
    const got = cachedAccountModels('acct-1')!
    expect(got.map((m) => m.name)).toEqual(['Default (recommended)', 'Opus 5.5', 'Haiku 5.5'])
    expect(got.map((m) => m.desc)).toEqual(['Best for daily use', 'Best for everyday, complex tasks', 'Fastest for quick questions'])
  })

  it('Fast 的说明跟着存;只有它变了也要重写', () => {
    noteAccountModels('acct-1', [row('a', 'A')])
    noteAccountModels('acct-1', [{ ...row('a', 'A'), fast: '2x speed' }])
    _resetModelsCacheMemo()
    expect(cachedAccountModels('acct-1')![0].fast).toBe('2x speed')
  })

  it('★ resolvedModel 跟着存 —— 丢了的话缓存那张单子会"一行都不打勾"', () => {
    // `findModelChoice` 靠它把 canonical id(`claude-opus-5`)和 SDK alias(`opus`)对上。
    // 这个字段在洗数据那一步最容易被漏掉,而漏掉之后一切正常、只是勾不见了(10-22 那个 bug)。
    noteAccountModels('acct-1', LIVE)
    _resetModelsCacheMemo() // = 重启一次,逼它走 coerce 那条路
    expect(cachedAccountModels('acct-1')!.map((m) => m.resolvedModel)).toEqual([
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5'
    ])
  })

  it('空单子不记 —— 一次问不到不该把上一份好数据抹掉', () => {
    noteAccountModels('acct-1', LIVE)
    noteAccountModels('acct-1', [])
    expect(cachedAccountModels('acct-1')).toEqual(LIVE)
  })

  it('内容没变就不重写盘', () => {
    noteAccountModels('acct-1', LIVE)
    const first = readFileSync(file(), 'utf8')
    noteAccountModels('acct-1', LIVE)
    // 时间戳会变,所以比整个文件就够 —— 一样说明这一趟根本没写。
    expect(readFileSync(file(), 'utf8')).toBe(first)
  })

  it('内容变了要重写(SDK 加了一档、或者说明改了)', () => {
    noteAccountModels('acct-1', LIVE)
    const next = [...LIVE, row('fable', 'Fable 5.1', 'Most capable for your hardest tasks')]
    noteAccountModels('acct-1', next)
    expect(cachedAccountModels('acct-1')).toEqual(next)
    noteAccountModels('acct-1', [row('opus', 'Opus 5.5', '说明改了')])
    expect(cachedAccountModels('acct-1')).toEqual([row('opus', 'Opus 5.5', '说明改了')])
  })

  it('账号 id 缺席(手机那条 op 没有账号入参)⇒ 交出最近写的那一份', () => {
    noteAccountModels('acct-1', LIVE)
    noteAccountModels('acct-2', [row('tencent/glm-5', 'tencent/glm-5')])
    // ⚠️ 这是**近似**:一台机器挂两个账号、而手机那段会话绑的是另一个时会拿错。
    //    写在这儿是为了让"它只是最近那份"这件事有据可查,不是把近似当成答案。
    expect(cachedAccountModels()).toEqual([row('tencent/glm-5', 'tencent/glm-5')])
  })

  it('解析不出账号 id 时落到 default 那个桶', () => {
    noteAccountModels('', LIVE)
    expect(cachedAccountModels(UNKNOWN_ACCOUNT_KEY)).toEqual(LIVE)
  })

  it('删账号要把它那份一起删掉(账号 id 会被复用)', () => {
    noteAccountModels('acct-1', LIVE)
    noteAccountModels('acct-2', [row('tencent/glm-5', 'tencent/glm-5')])
    forgetAccountModels('acct-1')
    expect(cachedAccountModels('acct-1')).toBeNull()
    expect(cachedAccountModels('acct-2')).toEqual([row('tencent/glm-5', 'tencent/glm-5')]) // 别的没动
  })

  it('★ 重启之后读得回来 —— 这才是它存在的理由(冷启动第一个 tab 就要有真单子)', () => {
    noteAccountModels('acct-1', LIVE)
    _resetModelsCacheMemo() // = 换了个进程
    expect(cachedAccountModels('acct-1')).toEqual(LIVE)
  })

  it('盘上那份缺字段 / 是垃圾时逐条洗干净,不整份丢', () => {
    writeFileSync(
      file(),
      JSON.stringify({
        'acct-1': {
          models: [
            { id: 'opus', name: 'Opus 5.5' }, // 缺 desc
            { id: 'x', name: '' }, // 空名字:丢(**不补一个编出来的名字**)
            { id: 'y' }, // 没名字:丢
            'not-an-object',
            { id: '', name: 'Default (recommended)', desc: '' }, // 空 id 是合法的
            { id: 'z', name: 'Z', desc: '', resolvedModel: '' } // 空 resolvedModel 当没给
          ],
          at: '2026-10-23T00:00:00.000Z'
        },
        'acct-bad': { models: 'not-an-array' },
        'acct-empty': { models: [{ id: 'q' }] } // 洗完一条不剩 ⇒ 整桶当没记过
      })
    )
    _resetModelsCacheMemo()
    expect(cachedAccountModels('acct-1')).toEqual([
      { id: 'opus', name: 'Opus 5.5', desc: '' },
      { id: '', name: 'Default (recommended)', desc: '' },
      { id: 'z', name: 'Z', desc: '' }
    ])
    expect(cachedAccountModels('acct-bad')).toBeNull()
    expect(cachedAccountModels('acct-empty')).toBeNull()
  })

  it('坏文件不抛,退回"没记过"', () => {
    writeFileSync(file(), '{ 这不是 json')
    _resetModelsCacheMemo()
    expect(cachedAccountModels('acct-1')).toBeNull()
    // store-file 的规矩:坏文件先另存为 .corrupt 再降级,别让一次静默损坏长得像首次启动。
    expect(existsSync(`${file()}.corrupt`)).toBe(true)
  })
})
