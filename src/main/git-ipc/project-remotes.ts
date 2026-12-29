// 一个项目的 git remote,**给插件看的那一份**(能力 `project.read`):去掉凭据,不列本机路径。
//
// 和 magit / 经典面板的 `remoteList` 分开,是因为这里要分清「不是仓库」和「没取到」——
// withRepoDir 把两者都当「不是仓库」,而插件据此判断要不要显示自己的标签,混在一起标签会莫名消失。
import { dirForProject, harnessForProject } from '../projects'
import { isRemoteHarness } from '../harness-store'
import { run, withGitOp, withRepoRoute } from '../git-run'
import { cleanRemoteUrl, parseRemoteV } from '../git-remote-url'

export type ProjectRemotes = { ok: true; remotes: Array<{ name: string; url: string }>; subdir: string } | { ok: false; error: string }

const firstLine = (s: string): string => s.trim().split('\n')[0].slice(0, 200)

/** 项目的目录和它在哪台机器上(null = 本机)。远程的没连着就到此为止:直接跑 git 会把睡着的 VM 叫起来。 */
export async function reachProject(projectId: string): Promise<{ ok: true; dir: string; host: string | null } | { ok: false; error: string }> {
  const dir = dirForProject(projectId)
  if (!dir) return { ok: false, error: '项目目录现在打不开' }
  const harness = harnessForProject(projectId)
  const host = isRemoteHarness(harness) ? harness : null
  if (host) {
    const { remoteFsTry } = await import('../harness/remote-fs')
    const r = await remoteFsTry(host, { op: 'raw.stat', path: dir }, { ifLive: true })
    if (!r.ok && r.failure.kind === 'unreachable') return { ok: false, error: '项目所在的机器没连上' }
  }
  return { ok: true, dir, host }
}

export async function projectRemotes(projectId: string): Promise<ProjectRemotes> {
  const at0 = await reachProject(projectId)
  if (!at0.ok) return at0
  const { dir, host } = at0
  const inOp = <T>(fn: () => Promise<T>): Promise<T> => withRepoRoute(dir, host, () => withGitOp('plugins:panels', projectId, fn))
  return inOp(async () => {
    const read = (argv: string[]): ReturnType<typeof run> => run(['--no-optional-locks', ...argv], { cwd: dir, class: 'read-fast', expectFailure: true })
    const at = await read(['rev-parse', '--show-prefix'])
    if (!at.ok) {
      // 报错文案钉死在英文(git-run 的 envFor)。只有这一句算「不是仓库」;超时、权限、断线都是没取到。
      if (/not a git repository/i.test(at.stderr)) return { ok: true, remotes: [], subdir: '' }
      return { ok: false, error: `没取到 git remote:${firstLine(at.stderr) || (at.timedOut ? 'git 超时' : 'git 没跑成')}` }
    }
    const list = await read(['remote', '-v'])
    if (!list.ok) return { ok: false, error: `没取到 git remote:${firstLine(list.stderr) || (list.timedOut ? 'git 超时' : 'git 没跑成')}` }
    const remotes: Array<{ name: string; url: string }> = []
    for (const r of parseRemoteV(list.stdout)) {
      const url = cleanRemoteUrl(r.url)
      if (url) remotes.push({ name: r.name, url })
    }
    return { ok: true, remotes, subdir: at.stdout.replace(/\/?\n?$/, '') }
  })
}
