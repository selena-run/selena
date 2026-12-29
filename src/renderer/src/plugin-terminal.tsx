// 插件 `terminal.open` 弹出来的终端浮层(主进程那一半见 main/plugins/terminal.ts)。
//
// 渲染层**拿不到命令**:主进程只告诉这里 termId / 标题 / 插件名;浮层挂好、量好行列后拿 termId 回去要
// start,主进程按它自己登记的那条命令起 pty。所以这块浮层没有能力让插件之外的东西改那条命令。
//
// 浮层标题上写明「来自插件「X」」—— 不然一个突然弹出来、要你输验证码的终端,看起来就是 Selena 自己要的。
// xterm 那块是 pty-pane.tsx 的 PtyPane(懒加载,xterm 不进主 bundle)。
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useFocusReturn } from './focus-return'
import type { PluginTerminalView } from '../../shared/plugins'

const PtyPane = lazy(() => import('./pty-pane').then((m) => ({ default: m.PtyPane })))

export function PluginTerminalHost() {
  const [views, setViews] = useState<PluginTerminalView[]>([])
  useEffect(() => {
    const add = (v: PluginTerminalView): void => setViews((xs) => [...xs.filter((x) => x.termId !== v.termId), v])
    const offOpen = window.api.plugins.onTerminalOpen(add)
    const offGone = window.api.plugins.onTerminalDismissed((id) => setViews((xs) => xs.filter((x) => x.termId !== id)))
    // 重载之后:主进程那边还在等「挂上来」的那几块补回来(已经起了 pty 的那些随旧页面一起被杀了)。
    void window.api.plugins.terminalPending().then((list) => list.forEach(add), () => {})
    return () => {
      offOpen()
      offGone()
    }
  }, [])
  const top = views[0]
  if (!top) return null
  return (
    <PluginTerminalModal
      key={top.termId}
      view={top}
      onClose={() => {
        window.api.plugins.terminalClose(top.termId)
        setViews((xs) => xs.filter((x) => x.termId !== top.termId))
      }}
    />
  )
}

function PluginTerminalModal({ view, onClose }: { view: PluginTerminalView; onClose: () => void }) {
  const rootRef = useRef<HTMLDivElement>(null)
  // 焦点还给叫它出来之前的地方 —— xterm 的隐藏 textarea 一定会把焦点拿走,不还的话掉在 body 上,层栈塌成 global。
  useFocusReturn(rootRef, true)
  const [exit, setExit] = useState<number | null>(null)
  const [flag, setFlag] = useState<string | null>(null)
  /**
   * 把剪贴板里那一行送进 pty 并回车 —— **一条不经过键盘、也不经过 DOM 焦点的路**。
   *
   * 插件终端多半是登录 / 输验证码:「弹窗 → 自动开浏览器 → 在浏览器里复制 → 切回 Selena」,而切回来只恢复
   * "窗口"焦点,不保证落回 xterm 那个隐藏 textarea 上。焦点不对时 ⌘V 连一个事件都不派发 —— 用户看到的
   * 就是"没有回显、也不报错"。pty-pane.tsx 里那套 window 级拦截把**键**那条路补上了,但它仍然要求"这一记键
   * 到得了渲染层";这颗按钮连那个前提都不要。
   *
   * 末尾补 `\r` = 顺手提交:CLI 的提示符要的是一行,粘完不提交等于没粘 —— "粘好了却卡在那儿"正是
   * 2026-09 用户报的登录失败的后半截。首尾空白先去掉(浏览器复制常带一个换行,会被当成提前回车)。
   */
  const paste = (): void => {
    void window.api.clipboard
      .readText()
      .then((text) => {
        const line = text.trim()
        if (!line) return setFlag('剪贴板里是空的 —— 先去复制那串码,再点这里。')
        setFlag(null)
        window.api.terminal.write(view.termId, `${line}\r`)
      })
      .catch(() => setFlag('读不到剪贴板,可以直接在终端里手打,然后按 Enter。'))
  }
  return (
    <div ref={rootRef} className="perm-overlay" role="dialog" aria-modal="true" aria-label={view.plugin ? `${view.title}(来自插件「${view.owner}」)` : view.title} data-plugin-terminal={view.plugin}>
      <div className="perm-card loginmodal">
        <div className="perm-card__head">
          <p className="perm-card__title">{view.title}</p>
        </div>
        <p className="perm-card__intro">
          {view.plugin
            ? `这个终端是插件「${view.owner}」打开的,不是 Selena 自己要的。在里面输入的东西会交给插件让它跑的那条命令。`
            : '这里跑的是那个命令行自己的登录:跟着提示在浏览器里授权,登录信息由它自己保存,Selena 不读。登完关掉这个窗口就行。'}
        </p>
        {exit != null && (
          <p className={exit === 0 ? 'perm-card__intro' : 'perm-card__flag'} data-plugin-terminal-exit={exit}>
            {exit === 0 ? '已经结束。' : `已经结束(退出码 ${exit})。`}
          </p>
        )}
        <div className="loginterm">
          <Suspense fallback={<div className="loginterm__loading">正在打开终端…</div>}>
            <PtyPane
              termId={view.termId}
              onExit={setExit}
              start={async (size, alive) => {
                if (!alive()) return
                const { cols, rows } = size()
                const ok = await window.api.plugins.terminalStart(view.termId, cols, rows).catch(() => false)
                if (!ok && alive()) setFlag('终端没能起来(插件可能已经停了)。')
              }}
            />
          </Suspense>
        </div>
        {flag && <p className="perm-card__flag">{flag}</p>}
        <div className="perm-card__actions">
          <button className="btn btn--ghost" type="button" data-plugin-terminal-close="" onClick={onClose}>
            {exit == null ? '关闭(结束它)' : '关闭'}
          </button>
          <span className="perm-card__spacer" />
          <button className="btn btn--ghost" type="button" data-plugin-terminal-paste="" disabled={exit != null} onClick={paste}>
            粘贴并回车
          </button>
        </div>
      </div>
    </div>
  )
}
