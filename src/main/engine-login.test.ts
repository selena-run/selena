// 引擎 CLI 自己的登录(§4.7):成没成只看重新问到的状态;终端怎么结束的只用来解释「为什么还没登上」。
import { describe, expect, it, vi } from 'vitest'
import { runEngineLogin } from './engine-login'
import type { PluginTerminalResult } from './plugins/terminal'
import type { EngineLogin } from '../shared/engine-detect'

const OUT: EngineLogin = { state: 'out' }
const IN: EngineLogin = { state: 'in', via: 'ChatGPT 账号', subscription: true }

function src(states: EngineLogin[], argv: string[] | null = ['/opt/my tools/codex', 'login']) {
  const onLoggedIn = vi.fn()
  return { s: { status: async () => states.shift() ?? OUT, command: () => argv, onLoggedIn }, onLoggedIn }
}
const term = (r: PluginTerminalResult) => vi.fn(async () => r)

describe('runEngineLogin', () => {
  it('没登录 → 登上了:命令带引号拼好,换进程的钩子叫一次', async () => {
    const { s, onLoggedIn } = src([OUT, IN])
    const open = term({ code: 0, reason: 'exit' })
    expect(await runEngineLogin(s, 'Codex', open)).toEqual({ message: '登录好了。', login: IN })
    expect(open).toHaveBeenCalledWith({ title: '登录 Codex', command: "'/opt/my tools/codex' 'login'" })
    expect(onLoggedIn).toHaveBeenCalledTimes(1)
  })

  it('人在浏览器授权完就把终端关了:照样算登上', async () => {
    const { s, onLoggedIn } = src([OUT, IN])
    expect((await runEngineLogin(s, 'Codex', term({ code: -1, reason: 'closed' }))).message).toBe('登录好了。')
    expect(onLoggedIn).toHaveBeenCalledTimes(1)
  })

  it('退出码 0 但状态还是没登录:不说成功,也不换进程', async () => {
    const { s, onLoggedIn } = src([OUT, OUT])
    const r = await runEngineLogin(s, 'Codex', term({ code: 0, reason: 'exit' }))
    expect(r.login).toEqual(OUT)
    expect(r.message).toContain('还没登录上')
    expect(onLoggedIn).not.toHaveBeenCalled()
  })

  it('本来就登着的重新登录:不换进程(可能有回合正在跑)', async () => {
    const { s, onLoggedIn } = src([IN, IN])
    await runEngineLogin(s, 'Codex', term({ code: 0, reason: 'exit' }))
    expect(onLoggedIn).not.toHaveBeenCalled()
  })

  it('没装:不开终端,把安装那句话带回来', async () => {
    const { s } = src([{ state: 'no-cli', hint: '没找到。安装:npm i -g @openai/codex' }], null)
    const open = term({ code: 0, reason: 'exit' })
    expect((await runEngineLogin(s, 'Codex', open)).message).toContain('npm i -g @openai/codex')
    expect(open).not.toHaveBeenCalled()
  })

  it('终端开不了(没窗口 / 已经开着一路):不抛,话带回来', async () => {
    const { s } = src([OUT])
    const r = await runEngineLogin(s, 'Codex', () => Promise.reject(new Error('terminal.open:已经开着一路终端')))
    expect(r).toEqual({ message: '登录终端没打开:已经开着一路终端', login: OUT })
  })
})
