// 每条命令对着真 magit 4.5.0 的录音重放:问的话、默认值、发出去的 git 都要一致。
// 录音由 scripts/magit-oracle/trace.el 导出;那边只记不跑,所以有一批差异来自录音环境,在下面逐条写明。
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { COMMANDS } from '../../shared/magit/commands'
import { BOUNDARY, NO_EQUIVALENT } from '../../shared/magit/cmd/misc'
import { bare, checkArgv } from '../../shared/magit/policy'
import { makeFixture } from './testutil'
import { run, spots, type Ev, type Spot } from './replay.testutil'

type Trace = Record<string, Record<string, [string, Ev[]]>>
const TRACE: Trace = JSON.parse(readFileSync(join(__dirname, 'oracle/trace.json'), 'utf8')) as Trace

/** 录音在这里就断了(要起编辑器、要图形环境、那边的桩答非所问……):只比到断掉的那一步。 */
const CUT = new RegExp([
  'started', 'view', '.*safe directory', 'EDITOR', 'Wrong type argument', 'Doing chmod', 'find-file-noselect', 'dired', 'Searching for program',
  'Cannot save the current worktree', 'End of file during', 'No next entry', 'No previous', 'Beginning of buffer', 'End of buffer',
  'This command requires', 'Setting current directory', 'Opening directory'
].map((s) => `^${s}`).join('|'))

/** 和录音不同、但不同得有道理的。 */
const WHY: Record<string, string> = {
  'magit-blame-next-chunk': '录音那边不在 blame 里也静默返回,我们说一声',
  'magit-blame-previous-chunk': '同上',
  'magit-blame-next-chunk-same-commit': '同上',
  'magit-blame-previous-chunk-same-commit': '同上',
  'magit-bundle-update-tracked': '录音的假标签没有说明文字,两边报错的话不同',
  'magit-commit-add-log': '录音那边的桩在取函数名时先断了',
  'magit-commit-reshelve': '日期是「现在」',
  'magit-copy-buffer-revision': '录音把字符串多包了一层括号',
  'magit-copy-section-value': '同上',
  'magit-delete-shelved-branch': '原文案误写成 Log shelved branch',
  'magit-diff-show-or-scroll-down': '看还是滚,由界面按有没有打开的 buffer 决定',
  'magit-diff-show-or-scroll-up': '同上',
  'magit-diff-trace-definition': '按函数追溯靠 Emacs 的语言模式',
  'magit-ediff-dwim': '短 hash 代替长 hash',
  'magit-fetch-refspec': '候选来自 ls-remote,录音那边真跑了、我们这边是假的',
  'magit-remote-prune-refspecs': '同上',
  'magit-file-rename': '录音桩给的 /tmp/FILE 在仓库外',
  'magit-gitignore-in-subdir': '同上',
  'magit-init': '同上',
  'magit-submodule-add': '同上',
  'magit-list-submodules': '录音那边开的是 tabulated-list,没记下来',
  'magit-log-move-to-revision': '跳转由界面做,这边的假界面总说找不到',
  'magit-log-move-to-parent': '同上',
  'magit-merge-dissolve': '原版会把当前分支自己当成默认的「合进哪里」',
  'magit-request-pull': 'magit 不走统一入口所以没录到,git 命令照发',
  'magit-reset-worktree': '同上(临时索引那几步)',
  'magit-snapshot-both': '同上',
  'magit-snapshot-index': '同上',
  'magit-snapshot-worktree': '同上',
  'magit-wip-commit': '同上',
  'magit-worktree-checkout': '录音只有一个 worktree 目录桩',
  'magit-stage-modified': '录音里 status 沾上了前一条命令的文件过滤',
  'magit-unstage-all': '同上',
  'magit-status-quick': '录音那边已经在 status 里了',
  'magit-toggle-buffer-lock': '归界面管',
  ...Object.fromEntries(['all', 'current', 'lower', 'base', 'upper'].map((k) => [`magit-smerge-keep-${k}`, '录音那边打开文件时就断了;光标也确实不在冲突里'])),
  'magit-visit-ref': '录音桩让它多问了一次;分支行上 magit-show-commit 本来就不问'
}
const PLUMBING = new Set(['write-tree', 'commit-tree', 'read-tree', 'ls-remote'])

const prompt = (s: string | null): string => (s ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\(default [^)]*\)/g, '').replace(/[:\s]+$/, '')
const argv = (a: Ev): string[] => a.map((s) => (s ?? '').replace(/^[RP]\//, '')).filter((s) => s !== '' && s !== '--')

function norm(ev: Ev[], mine: boolean): string[] {
  const out: string[] = []
  for (const e of ev) {
    const k = e[0] ?? ''
    if (['call', 'start', 'input', 'git'].includes(k)) {
      if (!(mine && PLUMBING.has(e[1] ?? ''))) out.push(['git', ...argv(e.slice(1))].join(' '))
    } else if (k === 'complete') {
      const d = mine ? e[2] : e.find((x) => x?.startsWith('def='))?.slice(4)
      out.push(`ask ${prompt(e[1])} [${(d ?? 'nil').replace(/^[("]+|[)"]+$/g, '').split(' ')[0].replace(/^R\//, '') || 'nil'}]`)
    } else if (k === 'complete-multi') out.push(`multi ${prompt(e[1])}`)
    else if (['yn', 'char', 'string', 'number', 'file', 'dir'].includes(k)) out.push(`${k} ${prompt(e[1])}`)
    else if (k === 'view') out.push(`view ${(e[1] ?? '').replace(/^magit-|-mode$/g, '')}`)
    else if (k === 'kill-new') out.push(`copy ${e[1]}`)
  }
  return out
}

const fx = makeFixture()
let at: Record<string, Spot>
beforeAll(async () => { at = await spots(fx.repo, fx.dir) })
afterAll(() => rmSync(dirname(fx.dir), { recursive: true, force: true }))

/** 发出去的每条 git 都得过主进程那道校验。 */
const refused: string[] = []

describe('命令对着真 magit 重放', () => {
  for (const scene of Object.keys(TRACE)) {
    it(`光标停在 ${scene}`, async () => {
      const bad: string[] = []
      const names = Object.keys(TRACE[scene]).filter((n) => COMMANDS[n])
      expect(names.length).toBeGreaterThan(300)
      let i = 0
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (i < names.length) {
          const n = names[i++], [end, ev] = TRACE[scene][n]
          const r = await run(n, at[scene], fx.repo, fx.dir)
          for (const a of r.argv) { const why = checkArgv(a.argv); if (why) refused.push(`${n}: git ${a.argv.join(' ')} — ${why}`) }
          for (const a of r.reads) { const b = bare(a), why = checkArgv(b, true); if (why) refused.push(`读 git ${b.join(' ')} — ${why}`) }
          if (WHY[n] || BOUNDARY[n] || NO_EQUIVALENT[n]) continue
          const want = norm(ev, false), cut = CUT.test(end), got = norm(r.ev, true).slice(0, cut ? want.length : undefined)
          const failed = !cut && end !== 'returned'
          if (want.join('\n') !== got.join('\n') || failed !== r.end.startsWith('error')) bad.push(`${n} [${end}] vs [${r.end}]\n  真: ${want.join(' | ')}\n  我: ${got.join(' | ')}`)
        }
      }))
      expect(bad).toEqual([])
    }, 60_000)
  }
  it('发出去的 git 都在白名单里', () => expect([...new Set(refused)]).toEqual([]))
})
