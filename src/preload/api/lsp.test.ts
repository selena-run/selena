// `coerceDocStatePush`(§17.7):主进程推来的「这份文件此刻什么处境」,一律当 unknown 验。
//
// 纪律只有一条:**认不出就整条回 null,绝不逐格兜默认值**。兜出来的那份一定长得像
// 「一切正常」(disabled:null / ready:[] / remote:null),而这条通道存在的全部意义
// 就是把「代码没问题」和「根本没人在看」分开。少说一拍无害 —— 下一次 didOpen 会再推一遍。

import { describe, expect, it } from 'vitest'
import { coerceDocStatePush } from './lsp'

const good = {
  projectId: 'p1',
  path: 'src/a.ts',
  state: {
    disabled: null,
    noSpec: null,
    ready: ['ts'],
    needsOptIn: ['eslint'],
    remote: null
  }
}

describe('coerceDocStatePush —— 形状坏了整条回 null', () => {
  it('合格的包原样过(各格都在)', () => {
    expect(coerceDocStatePush(good)).toEqual(good)
  })

  it('各种非对象 → null', () => {
    for (const v of [null, undefined, 0, 1, '', 'x', true, false]) expect(coerceDocStatePush(v)).toBeNull()
  })

  it('projectId / path 不是字符串 → null(不兜 \'\')', () => {
    expect(coerceDocStatePush({ ...good, projectId: 1 })).toBeNull()
    expect(coerceDocStatePush({ ...good, projectId: undefined })).toBeNull()
    expect(coerceDocStatePush({ ...good, path: null })).toBeNull()
    expect(coerceDocStatePush({ projectId: 'p1', state: good.state })).toBeNull()
  })

  it('state 缺席 / 不是对象 → null,而不是兜一份空处境', () => {
    // 分辨力:兜成 `{disabled:null,noSpec:null,ready:[],needsOptIn:[],remote:null}` 的实现,
    // 下游会读成「没人管这份文件」—— 对一份其实有人管的文件说了一句假话。
    expect(coerceDocStatePush({ projectId: 'p1', path: 'a.ts' })).toBeNull()
    expect(coerceDocStatePush({ projectId: 'p1', path: 'a.ts', state: null })).toBeNull()
    expect(coerceDocStatePush({ projectId: 'p1', path: 'a.ts', state: 'ok' })).toBeNull()
    expect(coerceDocStatePush({ projectId: 'p1', path: 'a.ts', state: 7 })).toBeNull()
  })
})

describe('coerceDocStatePush —— remote.status 认白名单', () => {
  const withRemote = (remote: unknown) => coerceDocStatePush({ ...good, state: { ...good.state, remote } })

  it('三个合法值各自原样过', () => {
    for (const status of ['pending', 'ok', 'unreachable'] as const) {
      expect(withRemote({ harnessId: 'vm-1', status })!.state.remote).toEqual({ harnessId: 'vm-1', status })
    }
  })

  it('认不出的 status → 整条 remote 变 null,**不**兜 \'ok\'', () => {
    for (const status of ['down', 'OK', '', null, undefined, 1, {}]) {
      const p = withRemote({ harnessId: 'vm-1', status })
      // 分辨力:兜 'ok' 的实现这里是 {harnessId:'vm-1',status:'ok'} —— "那台机器收下了"
      // 这句话是屏幕上安安静静的谎。兜 'unreachable'/'pending' 也不对:是在替它编结论。
      expect(p).not.toBeNull()
      expect(p!.state.remote).toBeNull()
    }
  })

  it('认不出的 status 不连累别的格:ready / needsOptIn 照常过', () => {
    const p = withRemote({ harnessId: 'vm-1', status: 'weird' })!
    expect(p.state.ready).toEqual(['ts'])
    expect(p.state.needsOptIn).toEqual(['eslint'])
  })

  it('缺 harnessId / harnessId 不是字符串 → remote 为 null', () => {
    expect(withRemote({ status: 'ok' })!.state.remote).toBeNull()
    expect(withRemote({ harnessId: 5, status: 'ok' })!.state.remote).toBeNull()
    expect(withRemote({ harnessId: null, status: 'unreachable' })!.state.remote).toBeNull()
  })

  it('remote 本身不是对象 → null', () => {
    for (const r of [null, undefined, 'vm-1', 3, true]) expect(withRemote(r)!.state.remote).toBeNull()
  })
})

describe('coerceDocStatePush —— 列表里混进非字符串,就地丢掉那一个', () => {
  const withState = (patch: Record<string, unknown>) =>
    coerceDocStatePush({ ...good, state: { ...good.state, ...patch } })

  it('ready 里混进数字 / null / 对象:只丢坏的,好的按原顺序留着', () => {
    const p = withState({ ready: ['ts', 5, null, { id: 'x' }, 'pyright', undefined] })
    // 分辨力:整条判废的实现这里是 null;原样放行的实现里会有 5 / null / {…} ——
    // 下游拿它们当 Map key 去 seen 里查,永远查不到,于是那行字永远是「还没有结果」。
    expect(p).not.toBeNull()
    expect(p!.state.ready).toEqual(['ts', 'pyright'])
  })

  it('needsOptIn 同理', () => {
    expect(withState({ needsOptIn: [1, 'eslint', false] })!.state.needsOptIn).toEqual(['eslint'])
  })

  it('ready / needsOptIn 不是数组 → 空数组(两个不是一回事:数组整体坏了不影响别的格)', () => {
    const p = withState({ ready: 'ts', needsOptIn: { 0: 'eslint' } })!
    expect(p.state.ready).toEqual([])
    expect(p.state.needsOptIn).toEqual([])
  })

  it('缺席的 ready / needsOptIn → 空数组,不抛', () => {
    const p = coerceDocStatePush({ projectId: 'p1', path: 'a.ts', state: { disabled: 'global' } })!
    expect(p.state.ready).toEqual([])
    expect(p.state.needsOptIn).toEqual([])
    expect(p.state.disabled).toBe('global')
  })
})

describe('coerceDocStatePush —— disabled / noSpec', () => {
  const withState = (patch: Record<string, unknown>) =>
    coerceDocStatePush({ ...good, state: { ...good.state, ...patch } })!

  it('disabled 认 global / project 两个值,别的一律 null', () => {
    expect(withState({ disabled: 'global' }).state.disabled).toBe('global')
    expect(withState({ disabled: 'project' }).state.disabled).toBe('project')
    for (const v of ['off', 'Global', true, 1, '', undefined]) expect(withState({ disabled: v }).state.disabled).toBeNull()
  })

  it('noSpec 只认字符串;其余一律 null', () => {
    expect(withState({ noSpec: '.f90' }).state.noSpec).toBe('.f90')
    for (const v of [1, true, {}, [], undefined]) expect(withState({ noSpec: v }).state.noSpec).toBeNull()
  })

  it('projectId / path 原样带过去,不做归一化', () => {
    const p = coerceDocStatePush({ ...good, projectId: '', path: 'a b/ü.ts' })!
    expect(p.projectId).toBe('')
    expect(p.path).toBe('a b/ü.ts')
  })
})
