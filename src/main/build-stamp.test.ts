// 读戳那一侧。形状/格式化的判据在 `src/shared/build-stamp.test.ts`,这里只钉**找文件**
// 和**坏文件不许把人带沟里**两件事。

import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// build-stamp.ts 顶层 import electron 只为了 `app.getAppPath()`。桩成一个可改的变量,
// 这样每条用例能把"产物在哪"指到自己的临时目录 —— 同 svgbob.test.ts 的做法。
let appPath = process.cwd()
vi.mock('electron', () => ({ app: { getAppPath: (): string => appPath } }))

import { __resetBuildStampForTest, buildStamp, stampSearchPaths } from './build-stamp'

let tmp = ''
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
  __resetBuildStampForTest()
})

/** 造一个"产物目录",`json` 给 null 表示**不写**那个文件。 */
function fakeApp(json: string | null): string {
  tmp = mkdtempSync(join(tmpdir(), 'selena-mbs-'))
  if (json !== null) {
    mkdirSync(join(tmp, 'out'), { recursive: true })
    writeFileSync(join(tmp, 'out', 'build-stamp.json'), json)
  }
  appPath = tmp
  return tmp
}

describe('stampSearchPaths —— 戳可能在哪(纯函数)', () => {
  const paths = stampSearchPaths({ appPath: '/A', resourcesPath: '/R' })

  // ★ 第一条必须是 appPath/out/…。`asar: false`(electron-builder.yml)下 dev 和打包后
  //   走的是**同一条相对路径**,找错了的症状是打包版永远显示"没有版本戳" —— 而那一档
  //   恰恰会被读成"这个产物来路不明",一个找路 bug 会伪装成一次真实的告警。
  it('★ 第一条是 appPath/out/build-stamp.json', () => {
    expect(paths[0]).toBe(join('/A', 'out', 'build-stamp.json'))
  })

  it('有 asar 兜底那条(万一哪天 asar 开了)', () => {
    expect(paths).toContain(join('/R', 'app.asar.unpacked', 'out', 'build-stamp.json'))
  })

  // ★ `process.resourcesPath` 是 **electron 注入的**,裸 node 下是 undefined。少了判空,
  //   `join(undefined, …)` 会抛 —— 而 `buildStamp()` 对外承诺绝不抛,且它在主进程启动
  //   早期就被调。一个诊断信息把 app 炸掉,代价和它的价值完全不成比例。
  it('★ 没有 resourcesPath(裸 node)也不抛,只是少一条候选', () => {
    expect(() => stampSearchPaths({ appPath: '/A' })).not.toThrow()
    expect(stampSearchPaths({ appPath: '/A' })).toEqual([join('/A', 'out', 'build-stamp.json')])
  })
})

describe('buildStamp', () => {
  it('读得到就给出来', () => {
    fakeApp(JSON.stringify({ srcHash: 'a1b2c3', builtAt: '2026-10-09T00:00:00.000Z', git: null }))
    expect(buildStamp()?.srcHash).toBe('a1b2c3')
  })

  it('文件不在 → null,不抛', () => {
    fakeApp(null)
    expect(buildStamp()).toBeNull()
  })

  // ★ 坏文件绝不能让读的人崩。它是个诊断信息,**没有任何一条启动路径该因为版本戳坏了起不来**
  //   —— 而 `buildStamp()` 在主进程启动早期就被调(index.ts 的 traceBuildStamp)。
  it.each([
    ['不是 JSON', '{ 这不是 json'],
    ['是 JSON 但形状不对', '{"hello":1}'],
    ['空文件', ''],
    ['JSON 是个数组', '[]']
  ])('★ 坏文件 → null,不抛:%s', (_name, body) => {
    fakeApp(body)
    expect(() => buildStamp()).not.toThrow()
    expect(buildStamp()).toBeNull()
  })

  // 缓存的是"启动时装的是哪一版"。app 跑着的时候有人重打了产物,这里仍该报启动时那一份 ——
  // 换过来的话,"我跑的是哪一版"会变成"盘上现在躺着哪一版",正好答非所问。
  it('读一次就缓存:事后换掉文件也不改口', () => {
    fakeApp(JSON.stringify({ srcHash: 'first1', builtAt: 'b', git: null }))
    expect(buildStamp()?.srcHash).toBe('first1')
    writeFileSync(join(tmp, 'out', 'build-stamp.json'), JSON.stringify({ srcHash: 'second', builtAt: 'b', git: null }))
    expect(buildStamp()?.srcHash).toBe('first1')
  })
})
