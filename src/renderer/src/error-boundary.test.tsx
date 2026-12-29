// @vitest-environment jsdom
//
// 错误边界的行为(设计文档 P1-6)。
//
// 为什么这一份必须是**真渲染**而不是读源码断言:错误边界属于"写了就以为有了"的东西 ——
// 挂错层级、fallback 自己再抛一次、`retry` 复用了刚崩过的实例,这几种坏法静态全看不出来。
// 唯一算数的判据是"真抛一个,看会不会白屏"。
//
// 这是本仓**第一份 jsdom 测试**(其余全是 environment:node;butler-sections.test.ts 那种是
// 读源码文本的约定测试)。所以用文件级 docblock 单独开 jsdom,不动全局配置 —— 主进程那批
// 纯逻辑测试没必要为此付一个 DOM 的启动成本。
//
// 不引 @testing-library:直接用 react-dom/client 就够,少一个依赖。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ErrorBoundary } from './error-boundary'

// React 会把边界捕获到的错误**照样**往 console.error 打一份(设计如此)。测试里静音它,
// 否则每个用例都刷一屏红字,真正的失败反而看不见。
const reported: Array<{ area: string; detail: string }> = []
const copied: string[] = []

let host: HTMLDivElement
let root: Root

function Boom({ when = true }: { when?: boolean }): React.ReactElement {
  if (when) throw new Error('渲染时炸了')
  return <div className="ok">好了</div>
}

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui)
  })
}

beforeEach(() => {
  reported.length = 0
  copied.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ;(globalThis as unknown as { window: Window }).window = window
  ;(window as unknown as { api: unknown }).api = {
    diag: { reportRendererError: (area: string, detail: string) => reported.push({ area, detail }) },
    clipboard: { writeText: (t: string) => copied.push(t) }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('没出错时', () => {
  it('原样渲染 children,而且包裹层用 display:contents(不生成盒子)', () => {
    render(
      <ErrorBoundary area="测试区">
        <div className="child">内容</div>
      </ErrorBoundary>
    )
    expect(host.querySelector('.child')?.textContent).toBe('内容')
    // 这一行是局部边界能塞进 flex/grid 布局而不动版式的**前提**
    expect(host.querySelector('.contents')).not.toBeNull()
    expect(host.querySelector('.errbox')).toBeNull()
  })
})

describe('子组件抛异常时', () => {
  it('**接得住** —— 出 fallback 卡片,不是白屏', () => {
    render(
      <ErrorBoundary area="对话">
        <Boom />
      </ErrorBoundary>
    )
    expect(host.querySelector('.errbox')).not.toBeNull()
    expect(host.textContent).toContain('对话出了点问题')
    expect(host.textContent).toContain('其它地方还能用')
  })

  it('局部边界给「重试」,根边界给「重新载入」', () => {
    render(
      <ErrorBoundary area="对话">
        <Boom />
      </ErrorBoundary>
    )
    expect(host.textContent).toContain('重试')
    expect(host.textContent).not.toContain('重新载入')

    act(() => root.unmount())
    root = createRoot(host)
    render(
      <ErrorBoundary reloadable>
        <Boom />
      </ErrorBoundary>
    )
    expect(host.textContent).toContain('重新载入')
    expect(host.querySelector('.errbox--full')).not.toBeNull()
  })

  it('**上报到主进程**:带上区域名 + 错误 + React 组件栈', () => {
    render(
      <ErrorBoundary area="助理面板">
        <Boom />
      </ErrorBoundary>
    )
    expect(reported).toHaveLength(1)
    expect(reported[0].area).toBe('助理面板')
    expect(reported[0].detail).toContain('渲染时炸了')
    expect(reported[0].detail).toContain('React 组件栈')
  })

  it('桥不在(preload 还没就位)时 fallback 照样渲染 —— 上报失败不能连累它', () => {
    ;(window as unknown as { api: unknown }).api = undefined
    expect(() =>
      render(
        <ErrorBoundary area="对话">
          <Boom />
        </ErrorBoundary>
      )
    ).not.toThrow()
    expect(host.querySelector('.errbox')).not.toBeNull()
  })

  it('fallback 里的「复制诊断信息」把详情送进剪贴板', () => {
    render(
      <ErrorBoundary area="对话">
        <Boom />
      </ErrorBoundary>
    )
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('复制'))
    act(() => {
      btn?.click()
    })
    expect(copied).toHaveLength(1)
    expect(copied[0]).toContain('渲染时炸了')
    expect(host.textContent).toContain('已复制')
  })
})

describe('重试', () => {
  it('**换 key 重建子树** —— 病因已消失时能真正恢复(不是复用刚崩过的实例)', () => {
    let shouldThrow = true
    function Flaky(): React.ReactElement {
      if (shouldThrow) throw new Error('第一次会炸')
      return <div className="recovered">恢复了</div>
    }
    render(
      <ErrorBoundary area="对话">
        <Flaky />
      </ErrorBoundary>
    )
    expect(host.querySelector('.errbox')).not.toBeNull()

    shouldThrow = false // 病因消失
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('重试'))
    act(() => {
      retry?.click()
    })

    expect(host.querySelector('.errbox')).toBeNull()
    expect(host.querySelector('.recovered')?.textContent).toBe('恢复了')
  })

  it('病因还在时再次接住,不会陷进循环', () => {
    render(
      <ErrorBoundary area="对话">
        <Boom />
      </ErrorBoundary>
    )
    const retry = (): void => {
      const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.includes('重试'))
      act(() => {
        b?.click()
      })
    }
    retry()
    retry()
    expect(host.querySelector('.errbox')).not.toBeNull() // 仍然是 fallback,不是白屏
    expect(reported.length).toBe(3) // 每次都如实上报一条
  })
})

describe('隔离性 —— 这才是局部边界存在的理由', () => {
  it('一个边界内崩掉,**兄弟子树照常渲染**', () => {
    render(
      <div>
        <ErrorBoundary area="对话">
          <Boom />
        </ErrorBoundary>
        <ErrorBoundary area="助理面板">
          <div className="sibling">助理面板还活着</div>
        </ErrorBoundary>
      </div>
    )
    expect(host.querySelector('.errbox')).not.toBeNull()
    expect(host.querySelector('.sibling')?.textContent).toBe('助理面板还活着')
  })

  it('**没有边界时整棵树会被卸载** —— 这就是修复前的白屏(反例,证明边界不是摆设)', () => {
    // React 18+ 的行为:未捕获的渲染异常会卸载整棵树。这里断言的正是"没有边界会怎样"。
    expect(() =>
      render(
        <div>
          <Boom />
          <div className="sibling">我本来应该在</div>
        </div>
      )
    ).toThrow('渲染时炸了')
    expect(host.querySelector('.sibling')).toBeNull() // 兄弟节点一起没了 = 白屏
  })
})
