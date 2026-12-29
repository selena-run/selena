// 设置页「这台机器上有没有这个引擎的命令行」那一行(多引擎方案 §4.5 R3)。
//
// 由 Selena 装的引擎(描述表 `selfInstall`)没有命令行可找:同一行改叫「组件」,给一颗安装按钮(engine-install.tsx)。
//
// Claude Code 不用这一行:它随 SDK 一起来,不用找。`EngineDetectRow` 查的是**这台 Mac**:检测在主进程跑
// (`harness:detect-engine`),从用户登录 shell 的 PATH 里找、跑一次 `--version`。执行节点上那份由节点自己查
// (node-engine-panel.tsx),画法共用下面的 `EngineDetectLine`。`hint` 是查的那一头拼好的整句话,原样显示。
import { useCallback, useEffect, useState } from 'react'
import type { EngineDetect } from '../../shared/engine-detect'
import type { HarnessRuntime } from '../../shared/harness'
import { ENGINES } from '../../shared/engines'
import { onEngineInstalled, useEngineInstall } from './engine-install'

/** 一行检测结果。`res`:`undefined` = 还没有结果(`checking` 时画「检测中…」);`null` = 这个引擎没有检测方法。 */
export function EngineDetectLine(props: {
  runtime: HarnessRuntime
  res: EngineDetect | null | undefined
  checking: boolean
  /** 右边那几颗按钮。 */
  children?: React.ReactNode
}): React.JSX.Element {
  const { runtime, res, checking, children } = props
  const self = ENGINES[runtime].selfInstall === true
  return (
    <div className="mcp__secret" data-engine-detect={runtime}>
      <span className="mcp__secret-name">{ENGINES[runtime].label} {self ? '组件' : '命令行'}</span>
      {/* 装在节点里的路径又长又没有空格:不许它撑宽这一行,否则右边的按钮被挤出面板。 */}
      <span className="settings__hint" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
        {res === undefined ? (
          checking ? '检测中…' : '—'
        ) : res === null ? (
          `这个引擎还没有检测方法。`
        ) : res.state === 'ok' ? (
          <>
            ✓ <b>{res.version}</b> · <code>{res.path}</code>
          </>
        ) : res.state === 'old' ? (
          <span className="settings__hint--bad">
            版本 <b>{res.version}</b> 太旧(至少要 {res.min})· <code>{res.path}</code>
          </span>
        ) : res.state === 'broken' ? (
          <span className="settings__hint--bad">
            {self ? (
              <>用不了:{res.error}</>
            ) : (
              <>
                找到了 <code>{res.path}</code>,但跑 <code>--version</code> 失败:{res.error}
              </>
            )}
          </span>
        ) : (
          <span className="settings__hint--bad">{res.hint}</span>
        )}
      </span>
      {children}
    </div>
  )
}

export function EngineDetectRow(props: { runtime: HarnessRuntime }): React.JSX.Element {
  const { runtime } = props
  // `undefined` = 还在查;`null` = 这个引擎没有检测(主进程没登记 detect)。两态说法不同,别并。
  const [res, setRes] = useState<EngineDetect | null | undefined>(undefined)
  const [checking, setChecking] = useState(false)
  const [why, setWhy] = useState('')

  const run = useCallback(async (): Promise<void> => {
    setChecking(true)
    setWhy('')
    try {
      setRes(await window.api.harness.detectEngine(runtime))
    } catch (e) {
      // IPC 本身没走通(不是"没装"):不编一个检测结果,原样说。
      setRes(undefined)
      setWhy(`检测没跑起来:${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setChecking(false)
    }
  }, [runtime])

  useEffect(() => {
    void run()
  }, [run])

  const self = ENGINES[runtime].selfInstall === true
  const install = useEngineInstall(runtime)
  useEffect(() => onEngineInstalled((r) => void (r === runtime && run())), [runtime, run])

  return (
    <>
      <EngineDetectLine runtime={runtime} res={res} checking={checking}>
        {/* 查的只是盘上在不在:显示正常也可能是坏的,所以一直给重装。 */}
        {self && res && (
          <button className="mcp__secret-save" type="button" disabled={install.installing} onClick={() => void install.start()}>
            {install.installing ? '装着…' : res.state === 'missing' ? '安装' : '重新安装'}
          </button>
        )}
        <button className="mcp__secret-save" type="button" disabled={checking} onClick={() => void run()}>
          {checking ? '检测中…' : '重新检测'}
        </button>
      </EngineDetectLine>
      {install.note && <span className={`settings__hint settings__hint--${install.note.bad ? 'bad' : 'accent'}`}>{install.note.text}</span>}
      {!self && res && (res.state === 'missing' || res.state === 'old') && (
        <span className="settings__hint">
          {res.state === 'old' && <>{res.hint}。</>}
          装完点「重新检测」。PATH 取的是你登录 shell 的(和终端里看到的一致);Selena 不随包附带这个命令。
        </span>
      )}
      {why && <span className="settings__hint settings__hint--bad">{why}</span>}
    </>
  )
}
