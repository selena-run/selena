// 跑一次 `npm install <spec>`(执行节点装引擎 / SDK;本机装 Cursor 的 SDK)。只回退出码和输出,判断留给调用方。零 electron。

import { spawn } from 'node:child_process'
import { engineEnv } from './engine-env'

/** 要下主包 + 几十 MB 的平台包,慢网络上分钟级是常态。但必须有上限:挂住的 npm 会占死调用方的单飞表。 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000

/** npm 报错留多少 —— 够认出是网络、权限还是版本不存在。 */
const ERR_KEEP = 600

export interface NpmResult {
  code: number | null
  /** stdout + stderr。 */
  err: string
}

/** `spec` 是 `包名@版本`:走数组参数、不拼 shell 串,包名由调用方写死。装包时会跑包里带的脚本,节点的凭据不给它;本机传用户 shell 的环境(`npm` 在那份 PATH 上)。 */
export function npmInstall(root: string, spec: string, env: NodeJS.ProcessEnv = engineEnv()): Promise<NpmResult> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (r: NpmResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    try {
      const child = spawn('npm', ['install', spec], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env })
      let err = ''
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ code: null, err: `超过 ${INSTALL_TIMEOUT_MS / 60000} 分钟没装完,已中止` })
      }, INSTALL_TIMEOUT_MS)
      // stdout 也收:npm 的进度和一部分错误走 stdout,只收 stderr 会丢掉线索。
      const take = (c: Buffer | string): void => {
        err += String(c)
      }
      child.stdout.on('data', take)
      child.stderr.on('data', take)
      child.on('error', (e: Error) => finish({ code: null, err: `跑不起来 npm:${e.message}` }))
      child.on('close', (code) => finish({ code, err }))
    } catch (e) {
      finish({ code: null, err: `跑不起来 npm:${String(e)}` })
    }
  })
}

/** 失败时给人看的那几行。 */
export function npmErrorTail(r: NpmResult): string {
  return r.err.trim().slice(-ERR_KEEP) || `npm 退出码 ${r.code === null ? '未知' : r.code},没给理由`
}
