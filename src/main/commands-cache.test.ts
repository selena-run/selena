// `/` 菜单的冷启动兜底缓存(commands-cache.ts)。
//
// 这一份的每条性质**在界面上都是静默的**:兜底本来就"什么都不弹",所以它坏了和它正常
// 工作长得一模一样。只能靠这里量。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import {
  LOCAL_ENGINE_KEY,
  cachedEngineCommands,
  forgetEngineCommands,
  noteEngineCommands,
  _resetCommandsCacheMemo
} from './commands-cache'

const file = (): string => join(userData, 'harness-commands.json')
const cmd = (name: string, description = ''): { name: string; description: string; argumentHint: string } => ({
  name,
  description,
  argumentHint: ''
})

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'cmds-cache-'))
  _resetCommandsCacheMemo()
})

describe('commands-cache', () => {
  it('没记过 → null(≠ 记过一份空的)', () => {
    // 判据就架在这个区别上:只有 null 才走兜底。`[]` 是"这台引擎真的没有命令"。
    expect(cachedEngineCommands(LOCAL_ENGINE_KEY)).toBeNull()
  })

  it('每条引擎各存一份,互不覆盖', () => {
    // 本机会话和远程会话可以同时开着,而两边的命令集不一样(远程那些 .md 长在 VM 里)。
    // 存一份全局的等于让后建的那段会话把前一段的菜单换掉。
    noteEngineCommands(LOCAL_ENGINE_KEY, [cmd('compact')])
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    expect(cachedEngineCommands(LOCAL_ENGINE_KEY)).toEqual([cmd('compact')])
    expect(cachedEngineCommands('vm-1')).toEqual([cmd('deploy', '发版')])
  })

  it('空清单不记 —— 一次失败不该把上一份好数据抹掉', () => {
    // `commandsFromQuery` 问不到时**吞异常回空数组**(那是对的:为一行描述弹报错没道理)。
    // 但那个空数组要是被记下来,下次冷启动就什么都没有了。
    noteEngineCommands('vm-1', [cmd('deploy')])
    noteEngineCommands('vm-1', [])
    expect(cachedEngineCommands('vm-1')).toEqual([cmd('deploy')])
  })

  it('内容没变就不重写盘', () => {
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    const first = readFileSync(file(), 'utf8')
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    // 时间戳会变,所以比整个文件就够 —— 一样说明这一趟根本没写。
    expect(readFileSync(file(), 'utf8')).toBe(first)
  })

  it('只有来源标签变了也算变 —— 不然冷启动那份会一直缺那一枚标签', () => {
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    noteEngineCommands('vm-1', [{ ...cmd('deploy', '发版'), source: 'skill' }])
    expect(cachedEngineCommands('vm-1')).toEqual([{ ...cmd('deploy', '发版'), source: 'skill' }])
  })

  it('内容变了要重写(描述从无到有也算变)', () => {
    // 开场就是这个形状:init 那份只有名字,随后 supportedCommands 那份带描述。
    noteEngineCommands('vm-1', [cmd('deploy')])
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    expect(cachedEngineCommands('vm-1')).toEqual([cmd('deploy', '发版')])
  })

  it('删引擎要把它那份一起删掉(harness id 会被复用)', () => {
    noteEngineCommands('vm-1', [cmd('deploy')])
    noteEngineCommands(LOCAL_ENGINE_KEY, [cmd('compact')])
    forgetEngineCommands('vm-1')
    expect(cachedEngineCommands('vm-1')).toBeNull()
    expect(cachedEngineCommands(LOCAL_ENGINE_KEY)).toEqual([cmd('compact')]) // 别的没动
  })

  it('重启之后读得回来(这才是它存在的理由)', () => {
    noteEngineCommands('vm-1', [cmd('deploy', '发版')])
    _resetCommandsCacheMemo() // = 换了个进程
    expect(cachedEngineCommands('vm-1')).toEqual([cmd('deploy', '发版')])
  })

  it('盘上那份缺字段 / 是垃圾时逐条洗干净,不整份丢', () => {
    // 菜单那边 `description.toLowerCase()` 碰到 undefined 就是整个菜单白屏。
    // 而整份丢等于把一条脏数据的代价扩大到"这台引擎再也没有兜底"。
    writeFileSync(
      file(),
      JSON.stringify({
        'vm-1': {
          commands: [
            { name: 'ok' }, // 缺 description / argumentHint
            { name: '' }, // 空名字:丢
            { description: '没名字' }, // 没名字:丢
            'not-an-object',
            { name: 'term', terminal: true, aliases: ['t', 7] },
            // 来源标签:认得的两个值留下,别的(手改过、或者下一版加的新值)丢掉。
            { name: 'sk', source: 'skill' },
            { name: 'weird', source: 'mine' },
            // ★ 盘上可能躺着一份**这个版本之前写的、带重复的**清单(用户 2026-09-18 的现场)。
            //   读的时候就洗掉 —— 否则冷启动那一口菜单照样画四行,而重启一次也治不好。
            { name: 'sk', source: 'skill' }
          ],
          at: '2026-09-17T00:00:00.000Z'
        },
        'vm-bad': { commands: 'not-an-array' }
      })
    )
    _resetCommandsCacheMemo()
    expect(cachedEngineCommands('vm-1')).toEqual([
      { name: 'ok', description: '', argumentHint: '' },
      { name: 'term', description: '', argumentHint: '', aliases: ['t'], terminal: true },
      { name: 'sk', description: '', argumentHint: '', source: 'skill' },
      { name: 'weird', description: '', argumentHint: '' }
    ])
    expect(cachedEngineCommands('vm-bad')).toBeNull()
  })

  it('坏文件不抛,退回"没记过"', () => {
    writeFileSync(file(), '{ 这不是 json')
    _resetCommandsCacheMemo()
    expect(cachedEngineCommands('vm-1')).toBeNull()
    // store-file 的规矩:坏文件先另存为 .corrupt 再降级,别让一次静默损坏长得像首次启动。
    expect(existsSync(`${file()}.corrupt`)).toBe(true)
  })
})
