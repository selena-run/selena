// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { FsEntry } from '../../shared/fs'
import type { OpenDoc } from './write-file'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { writeFileAs } = await import('./write-file')

const TREE: Record<string, FsEntry[]> = {
  '': [
    { name: 'docs', type: 'dir', size: 0 },
    { name: 'src', type: 'dir', size: 0 },
    { name: 'README.md', type: 'file', size: 0 }
  ],
  src: [{ name: 'app.ts', type: 'file', size: 0 }],
  docs: [{ name: 'a.md', type: 'file', size: 0 }]
}
const onDisk = (p: string): boolean => {
  const cut = p.lastIndexOf('/')
  return (TREE[p.slice(0, Math.max(0, cut))] ?? []).some((e) => e.name === p.slice(cut + 1))
}

/** 填 `typed`,两道问句都答 `yes`,回屏幕上说的话和真做了的事。 */
async function run(typed: string | null, over: Partial<OpenDoc> | null = {}, yes = true, ok = true) {
  const log: string[] = []
  const ask = vi.fn(async () => typed)
  const said = await writeFileAs(
    over && { path: 'src/app.ts', text: '改过的', dirty: true, root: null, settled: () => log.push('settled'), ...over },
    {
      ask,
      list: async (d) => TREE[d] ?? [],
      exists: async (p) => onDisk(p),
      confirm: async (title, _label, p) => {
        log.push(`问:${title} ${p}`)
        return yes
      },
      write: async (p, text) => {
        log.push(`写:${p}=${text}`)
        return { ok }
      },
      saveHere: async () => '已保存',
      open: (p) => log.push(`开:${p}`)
    }
  )
  return { said, log, ask }
}

describe('writeFileAs', () => {
  it('★ 默认填着当前路径;写完才算有着落,再切过去', async () => {
    const r = await run('src/copy.ts')
    expect(r.ask).toHaveBeenCalledWith('src/app.ts')
    expect(r).toMatchObject({
      said: '已另存为 src/copy.ts',
      log: ['写:src/copy.ts=改过的', 'settled', '开:src/copy.ts']
    })
  })

  it('填一个目录(带不带斜杠、`..`)= 放进去,名字照旧', async () => {
    for (const [typed, to] of [
      ['docs/', 'docs/app.ts'],
      ['docs', 'docs/app.ts'],
      ['src/..', 'app.ts'],
      ['/', 'app.ts']
    ]) {
      expect((await run(typed)).said).toBe(`已另存为 ${to}`)
    }
  })

  it('★ 已经有了 / 目录还没有:先问;说不就一个字节都不写', async () => {
    for (const [typed, q] of [
      ['docs/a.md', '问:已经有这个文件了 docs/a.md'],
      ['new/deep/x.ts', '问:还没有这个目录 new/deep/']
    ]) {
      expect(await run(typed, {}, false)).toMatchObject({ said: null, log: [q] })
      expect((await run(typed)).log).toEqual([q, `写:${typed}=改过的`, 'settled', `开:${typed}`])
    }
  })

  it('★ 没写成:照实说,改动仍算没存,也不切过去', async () => {
    expect(await run('src/copy.ts', {}, true, false)).toMatchObject({
      said: '没存上 src/copy.ts',
      log: ['写:src/copy.ts=改过的']
    })
  })

  it('还是原来那个路径 = 照常保存;镜像里的同名文件是另一回事,要问', async () => {
    expect(await run('src/app.ts')).toMatchObject({ said: '已保存', log: [] })
    expect((await run('src/app.ts', { root: '/tmp/镜像' })).log[0]).toBe('问:已经有这个文件了 src/app.ts')
  })

  it('取消不吭声;没东西可存、没写路径都说一句', async () => {
    expect((await run(null)).said).toBeNull()
    expect((await run('  ')).said).toBe('没写路径,没有存')
    expect((await run('x', null)).said).toContain('没有开着的文件')
    expect((await run('x', { path: 'a.png', text: null })).said).toContain('没法另存')
  })

  it('项目外的文件只把名字带过来', async () => {
    expect((await run(null, { path: '/etc/hosts' })).ask).toHaveBeenCalledWith('hosts')
  })
})
