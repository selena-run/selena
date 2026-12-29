// 测试用的 GitIo:裸 execFile,不经 git-run。
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { GitIo } from '../../shared/magit/ctx'

export function makeFixture(): { dir: string; repo: string } {
  const dir = join(mkdtempSync(join(tmpdir(), 'magit-fx-')), 'fx')
  execFileSync('bash', [resolve('scripts/magit-oracle/fixture.sh'), dir], { stdio: 'pipe' })
  return { dir, repo: join(dir, 'r') }
}

export const fxEnv = (dir: string): NodeJS.ProcessEnv => ({
  ...process.env, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', TZ: 'Asia/Shanghai',
  GIT_EDITOR: 'true', GIT_AUTHOR_DATE: '2026-12-20T10:00:00+0800', GIT_COMMITTER_DATE: '2026-12-20T10:00:00+0800'
})

export function testIo(root: string, dir: string): GitIo {
  return {
    root,
    read: (args, opts) =>
      new Promise((res) => {
        const p = execFile('git', args, { cwd: root, env: fxEnv(dir), maxBuffer: 64e6 }, (err, out) => {
          const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
          res(code === 0 || opts?.okCodes?.includes(code) ? out : null)
        })
        if (opts?.stdin !== undefined) p.stdin?.end(opts.stdin)
      }),
    file: async (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
    list: async (p) => { try { return readdirSync(p) } catch { return [] } }
  }
}
