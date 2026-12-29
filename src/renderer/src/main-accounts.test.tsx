// @vitest-environment jsdom
//
// 「账号还没读到」和「用引擎自己的登录」都没有账号记录,得分得开:混在一起时,启动那一下会用 codex 自己的登录
// 给网关账号的项目另起一个进程。

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

let answer: (v: unknown[]) => void = () => {}
const accounts = new Promise<unknown[]>((r) => (answer = r))
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  account: { list: () => accounts },
  model: { status: vi.fn().mockResolvedValue({ config: { accountId: 'subscription' } }) },
  project: { list: vi.fn().mockResolvedValue({ projects: [{ id: 'p', harnessId: 'cx' }], currentProjectId: 'p' }) },
  harness: { list: vi.fn().mockResolvedValue([{ id: 'cx', name: 'Codex', runtime: 'codex', location: 'local' }]) }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useMainAccounts } = await import('./chat-views')

it('账号表没读到时 ready 是 false;读到了、用的是引擎自己的登录时是 true', async () => {
  let got: ReturnType<typeof useMainAccounts> | undefined
  const Probe = (): null => {
    got = useMainAccounts('p')
    return null
  }
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(<Probe />))
  expect(got).toEqual({ ready: false, live: null, bound: null })
  await act(async () => answer([{ id: 'subscription', name: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }]))
  expect(got).toEqual({ ready: true, live: null, bound: null })
  await act(async () => root.unmount())
})
