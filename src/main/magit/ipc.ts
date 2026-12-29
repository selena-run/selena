// 新 magit 的唯一一条通道。协议见 shared/magit/wire.ts;校验在 exec.ts / policy.ts。
import { app, shell } from 'electron'
import { CH } from '../../shared/api/channels'
import { checkReq } from '../../shared/magit/policy'
import type { MagitAsk, MagitReply, RunRes } from '../../shared/magit/wire'
import { gitHostFor, withRepoRoute } from '../git-run'
import { afterWrite, forgetIsRepo, on, repoAt, withProjectDir } from '../git-ipc/shared'
import { gitReadFile, gitReaddir } from '../git-fs'
import { abandonEdits, finishEdit, killProc, pendingEdits, procLog, readGit, readable, repoIo, repoOf, resolveDir, runFs, runGit, type Repo } from './exec'
import { listProjects } from '../projects'
import { refCherries, renderBuffer } from './render'

const deps = { trash: async (p: string): Promise<boolean> => { try { await shell.trashItem(p); return true } catch { return false } } }
const fail = (err: string): RunRes => ({ done: { ok: false, code: -1, out: '', err } })

const EMPTY: MagitReply = {
  where: null, read: null, file: null, list: [], buffer: { ok: false, error: 'Not inside a Git repository' },
  cherries: [], kill: false, run: fail('Not inside a Git repository'), edit: fail('Not inside a Git repository'), edits: [], fs: { ok: false, error: 'Not inside a Git repository' }
}

/** 在 Selena 里开过的、和手上这个在同一台机器上的项目目录:`magit-list-repositories` 列的就是它们。 */
const opened = (host: string | null): { name: string; dir: string }[] =>
  listProjects().projects.filter((p) => gitHostFor(p.dir) === host).map((p) => ({ name: p.name, dir: p.dir }))

async function answer(repo: Repo, prefix: string, a: MagitAsk): Promise<MagitReply[keyof MagitReply]> {
  switch (a.k) {
    case 'where': return { root: repo.root, prefix }
    case 'read': return readGit(repo.root, a.argv, { ...(a.stdin === undefined ? {} : { stdin: a.stdin }), ...(a.okCodes ? { okCodes: a.okCodes } : {}) })
    case 'file': return readable(repo, a.path) ? gitReadFile(a.path) : null
    case 'list': return readable(repo, a.path) ? gitReaddir(a.path) : []
    case 'buffer': {
      const why = checkReq(a.req)
      return why ? { ok: false, error: why } : renderBuffer(repoIo(repo.root), a.req, { procs: () => procLog(repo.root), repos: () => opened(gitHostFor(repo.root)).map((d) => ({ name: d.name, dir: d.dir, io: repoIo(d.dir) })) })
    }
    case 'cherries': return checkReq({ mode: 'refs', revs: [a.focus, a.ref] }) ? [] : refCherries(repoIo(repo.root), a.focus, a.ref)
    case 'kill': return killProc(repo.root, +a.id)
    case 'run': return settle(runGit(repo, a.argv, a.o))
    case 'edit': return settle(finishEdit(repo.root, a.id, a.text))
    case 'edits': return pendingEdits(repo.root)
    case 'fs': return afterWrite(runFs(repo, a.op, deps))
  }
}
/** 跑成了一条写的:通知别处重扫。 */
async function settle(p: Promise<RunRes>): Promise<RunRes> {
  const r = await p
  if ('done' in r) await afterWrite(Promise.resolve(r.done))
  return r
}

export function registerMagitHandlers(): void {
  app.on('before-quit', abandonEdits)
  on(CH.git.magit, async (_e, ask, at, pid) => {
    const a = ask as MagitAsk
    if (!a || typeof a !== 'object' || !(a.k in EMPTY)) return null
    return withProjectDir<unknown>(pid, EMPTY[a.k], async (dir) => {
      const here = await repoAt(dir), host = gitHostFor(dir)
      if (!here) {
        // 还不是仓库:只许建一个 / 克隆一个,和看看目标在不在;建在子目录里的那个随后照常能用。
        const bare: Repo = { root: dir, gitDir: `${dir}/.git` }
        return withRepoRoute(dir, host, async () => {
          const sub = a.k === 'run' && a.o.dir ? a.o.dir : typeof at === 'string' && at ? at : null
          if (sub && sub !== dir) {
            const to = await resolveDir(bare, sub), top = to && (await repoIo(to).read(['rev-parse', '--show-toplevel']))?.trim()
            const other = top ? await repoOf(top) : null
            return other ? answer(other, '', a) : EMPTY[a.k]
          }
          if (a.k === 'where') return { root: dir, prefix: '', none: true }
          if (a.k === 'fs' && a.op.op === 'exists') return runFs(bare, a.op, deps)
          if (a.k === 'list' && readable(bare, a.path)) return gitReaddir(a.path)
          if (a.k !== 'run' || !['init', 'clone'].includes(a.argv[0])) return EMPTY[a.k]
          const r = await settle(runGit(bare, a.argv, a.o))
          forgetIsRepo(dir)
          return r
        })
      }
      return withRepoRoute(here.root, host, async () => {
        const base = await repoOf(here.root)
        if (!base) return EMPTY[a.k]
        if (typeof at !== 'string' || !at || at === here.root) return answer(base, here.prefix, a)
        const to = (await resolveDir(base, at)) ?? opened(host).find((p) => p.dir === at)?.dir
        if (!to) return EMPTY[a.k]
        return withRepoRoute(to, host, async () => {
          const top = (await repoIo(to).read(['rev-parse', '--show-toplevel']))?.trim()
          const other = top ? await repoOf(top) : null
          return other ? answer(other, '', a) : EMPTY[a.k]
        })
      })
    })
  })
}
