// ─────────────────────────────────────────────────────────────────────────────
// 渲染层错误边界(设计文档 P1-6)
// ─────────────────────────────────────────────────────────────────────────────
//
// 此前全应用**一个都没有**。React 18+ 对未捕获的渲染异常的处理是**卸载整棵树** —— 所以
// App() 里那 41 个 effect、或任意一个子组件里的一次 `undefined.x`,结果都是一块纯白窗口。
// 打包版默认不开 DevTools,白屏时连 console 都看不到,只能整个重启 app。
// 主进程那边为此专门写了崩溃日志(还写炸过一次,见 P0-1),渲染层这边一行都没有。
//
// 两层用法:
//  · 根部(main.tsx)—— 最后一道网,整窗坏掉时至少给一张能重新载入的卡片。
//  · 局部(对话时间线 / 秘书面板 / 编辑器域 / 待办)—— **一处崩不带走整个窗口**。这一层才是
//    日常真正救命的:时间线渲染一条畸形消息不该让你连秘书面板都用不了。
//
// 刻意的取舍:
//  · 卡片的活是**先把这一块救回来**(一颗「重试 / 重新载入」),所以正文只说哪块坏了、点什么。
//    完整的错误 + 堆栈 + React 组件栈一键进剪贴板(「复制诊断信息」),同时落进主进程崩溃日志 ——
//    堆栈真正有用的地方是贴给 agent / 翻日志,不是在一张小卡片里横向滚着读。
//  · 局部边界默认**不**给「重新载入整页」(那会丢掉别的面板里的状态),只给「重试这一块」。
//  · 上报走 `diag.reportRendererError` 进主进程那份**已经修好**的有界日志 —— 顺序很重要:
//    往一个会自我放大的日志器里灌错误,正是 P0-1 的形状。

import { Component, type ErrorInfo, type ReactNode } from 'react'

// ── dev 专用:手动触发一次 fallback,好拿眼睛看版式 ──────────────────────────────
//
// 为什么需要这个开关:**没有任何正常操作能让 React 抛异常**,所以 fallback 卡片的观感在
// 平时压根看不到 —— 改完 CSS 也无从确认。(这也正是这套边界的 e2e 第一版出现"假绿"的根因:
// 试图在页面里 monkey-patch 制造渲染异常,在压缩产物里打不进 React 的 render 阶段。)
//
// 用法(`npm run dev` 下,在 DevTools console)——**值必须与 area 逐字相同**:
//     localStorage.setItem('selena.testThrow', '这个对话')   // 对话时间线(局部)
//     localStorage.setItem('selena.testThrow', '秘书面板')
//     localStorage.setItem('selena.testThrow', '代码面板')
//     localStorage.setItem('selena.testThrow', '待办')
//     localStorage.setItem('selena.testThrow', 'root')       // 根边界(整窗那张)
//     location.reload()
//   看完清掉:localStorage.removeItem('selena.testThrow'); location.reload()
//
// ⚠️ 两件事别当成 bug:
//  ① **控制台照样会有一条红色 Error。** 那是 React 的设计:边界捕获之后它仍会往
//     console.error 再打一份(单测里得专门静音它,否则每个用例刷一屏红字)。判据是卡片
//     有没有出来,不是控制台有没有红字。你贴出来的那段正文就是「复制诊断信息」的内容。
//  ② **armed 状态下点「重试」不会恢复** —— 重挂子树时 Armed 又会抛,于是又回到 fallback
//     (这条路径由 error-boundary.test.tsx 的「病因还在时再次接住」守着)。想验"病因消失后
//     能真恢复",顺序是:先 `localStorage.removeItem(...)`,**再**点「重试」。
//
// `import.meta.env.DEV` 由 Vite 在**编译期**替换成字面量 false,所以整段(含 Armed 组件)
// 在生产产物里被 tree-shake 掉 —— 打包后这个开关不存在,不是"存在但关着"。
const DEV_ARMABLE = import.meta.env.DEV

/** 抛在**子组件**里(不能抛在 ErrorBoundary 自己的 render 里 —— 边界接不住自己的异常,
 *  那样会冒泡到父边界,看到的就是根 fallback 而不是想看的那个局部 fallback)。 */
function Armed({ area }: { area: string }): null {
  let armed: string | null = null
  try {
    armed = localStorage.getItem('selena.testThrow')
  } catch {
    /* localStorage 不可用就当没开 */
  }
  if (armed && armed === area) {
    throw new Error(`ErrorBoundary 自检(area=${area})—— 由 localStorage['selena.testThrow'] 触发`)
  }
  return null
}

interface Props {
  children: ReactNode
  /** 出现在文案里的区域名(「对话」「秘书面板」…)。不给 = 根边界。 */
  area?: string
  /** 给出「重新载入」而不是「重试」。根边界用。 */
  reloadable?: boolean
}

interface State {
  error: Error | null
  info: string
  copied: boolean
  /** 重挂计数:换 key 才能让子树真正重建(光把 error 清掉,React 会复用坏掉的实例)。 */
  attempt: number
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, info: '', copied: false, attempt: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const where = this.props.area ?? '根组件'
    const detail = [
      `区域:${where}`,
      `${error.name}: ${error.message}`,
      error.stack ?? '(无堆栈)',
      '--- React 组件栈 ---',
      info.componentStack ?? '(无)'
    ].join('\n')
    this.setState({ info: detail })
    // 送进主进程的崩溃日志(有界、会轮转)。桥不在也不能让 fallback 自己再崩一次。
    try {
      window.api?.diag?.reportRendererError?.(where, detail)
    } catch {
      /* 上报是尽力而为 */
    }
  }

  private retry = (): void => {
    this.setState((s) => ({ error: null, info: '', copied: false, attempt: s.attempt + 1 }))
  }

  private copy = (): void => {
    try {
      window.api?.clipboard?.writeText?.(this.state.info)
      this.setState({ copied: true })
    } catch {
      /* ignore */
    }
  }

  override render(): ReactNode {
    const { error, copied } = this.state
    if (!error) {
      // key 随 attempt 变 —— 「重试」时子树整个重建,而不是复用刚崩过的那些实例。
      return (
        <div key={this.state.attempt} className="contents">
          {DEV_ARMABLE ? <Armed area={this.props.area ?? 'root'} /> : null}
          {this.props.children}
        </div>
      )
    }

    const where = this.props.area
    return (
      <div className={`errbox${this.props.reloadable ? ' errbox--full' : ''}`} role="alert">
        <div className="errbox__card">
          <div className="errbox__title">{where ? `${where}出了点问题` : '界面出了点问题'}</div>
          <div className="errbox__body">
            {where
              ? '这一块暂时画不出来,其它地方还能用。点「重试」通常就好了。'
              : '不是你的操作有问题。点「重新载入」通常就好了;你的对话和待办都已经存好,不会丢。'}
          </div>
          <div className="errbox__actions">
            {this.props.reloadable ? (
              <button className="btn btn--primary" onClick={() => window.location.reload()}>
                重新载入
              </button>
            ) : (
              <button className="btn btn--primary" onClick={this.retry}>
                重试
              </button>
            )}
            <button className="btn btn--ghost" onClick={this.copy}>
              {copied ? '已复制' : '复制诊断信息'}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
