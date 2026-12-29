// 标签与 notes:magit-tag.el / magit-notes.el。
import type { Cmds, Cx } from '../cx'
import {
  confirm, die, must, qLines, readBranchOrCommit, readName, readRemote, readTag, regionValues, revFormat, stashAt, tags
} from '../cx'
import { remoteRefs } from './remote'

const T = (x: Cx): string[] => x.args('magit-tag')
const RELEASE = /^(.*?(?:[-_/]|v|V)?)(\d+(?:[.\-_a-zA-Z0-9]*))$/

/** 版本号从大到小:`[版本, 标签, 说明]`。 */
async function releases(x: Cx): Promise<[string, string, string][]> {
  const list = (await qLines(x, 'tag', '-n')).flatMap((l): [string, string, string][] => {
    const m = /^(\S+) +(.*)$/.exec(l)
    const v = m && RELEASE.exec(m[1])
    return m && v ? [[v[2], m[1], m[2]]] : []
  })
  const key = (v: string): number[] => v.split(/[^0-9]+/).filter(Boolean).map(Number)
  return list.sort((a, b) => {
    const [p, s] = [key(a[0]), key(b[0])]
    for (let i = 0; i < Math.max(p.length, s.length); i++) if ((p[i] ?? -1) !== (s[i] ?? -1)) return (s[i] ?? -1) - (p[i] ?? -1)
    return 0
  })
}

const some = (one: string, many: string, v: string[]): string => (v.length === 1 ? one.replace('%s', v[0]) : `${v.join('\n')}\n\n${many.replace('%d', String(v.length))}`)

export const TAG: Cmds = {
  async 'magit-tag-create'(x) {
    const name = (await x.read('Create tag', tags(x), {})).trim()
    if (!name || name.startsWith('-')) die(`Invalid name: ${name}`)
    const at = await readBranchOrCommit(x, 'Place tag on')
    const a = T(x)
    await must(x, ['tag', ...(x.arg !== null && !a.includes('--annotate') ? ['--annotate'] : []), ...a, name, at])
  },
  async 'magit-tag-delete'(x) {
    const many = regionValues(x, ['tag'])
    if (many) await confirm(x, some('Delete %s', 'Delete %d tags', many))
    await must(x, ['tag', '-d', ...(many ?? [await readTag(x, 'Delete tag')])])
  },
  async 'magit-tag-prune'(x) {
    const r = await readRemote(x, 'Prune tags using remote')
    const mine = tags(x)
    const theirs = (await remoteRefs(x, r, '--tags')).map((n) => n.replace(/^refs\/tags\//, ''))
    const l = mine.filter((t) => !theirs.includes(t)), o = theirs.filter((t) => !mine.includes(t))
    if (!l.length && !o.length) x.msg('Same tags exist locally and remotely')
    const dl = l.length > 0 && (await x.yn(`${some('Delete %s locally', 'Delete %d tags locally', l)}? `))
    const dr = o.length > 0 && (await x.yn(`${some('Delete %s from remote', 'Delete %d tags from remote', o)}? `))
    if (dl) await must(x, ['tag', '-d', ...l])
    if (dr) await must(x, ['push', r, ...o.map((t) => `:${t}`)])
  },
  async 'magit-tag-release'(x) {
    let a = T(x)
    const last = (await releases(x))[0]
    const msg = await revFormat(x, '%s')
    const ver = /^Release version (.+)$/i.exec(msg)?.[1]
    let tag: string
    if (!last) {
      if (!a.includes('--edit')) a = ['--edit', ...a]
      tag = await readName(x, 'Create first release tag', ver ? (/^\d/.test(ver) ? `v${ver}` : ver) : null)
    } else if (ver) tag = (RELEASE.exec(last[1])?.[1] ?? '') + ver
    else tag = await readName(x, `Create release tag (previous was ${last[1]})`, last[1])
    const v = RELEASE.exec(tag)?.[2] ?? tag
    let m: string[] = []
    if (a.some((s) => /^--(annotate|local-user|sign)/.test(s))) {
      const [pver, ptag, pmsg] = last ?? ['', '', '']
      const repo = x.io.root.split('/').filter(Boolean).at(-1) ?? ''
      const text = pver && pmsg.includes(pver) ? pmsg.replace(pver, v)
        : ptag && pmsg.includes(ptag) ? pmsg.replace(ptag, tag)
          : `${repo.replace(/[a-z]+/gi, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase())} ${v}`
      m = ['-m', text]
    }
    await must(x, ['tag', ...a, ...m, tag])
    x.open({ mode: 'refs', revs: ['HEAD'], args: x.args('magit-show-refs') })
  }
}

const note = (verb: string, p: string) => async (x: Cx): Promise<void> => {
  const c = await readBranchOrCommit(x, p, stashAt(x))
  const r = x.args('magit-notes').find((a) => a.startsWith('--ref='))
  await must(x, ['notes', ...(r ? [r] : []), verb, c])
}

export const NOTES: Cmds = {
  'magit-notes-edit': note('edit', 'Edit notes'),
  'magit-notes-remove': note('remove', 'Remove notes'),
  'magit-notes-merge': async (x) => {
    const s = x.args('magit-notes').filter((a) => a.startsWith('--strategy='))
    await must(x, ['notes', 'merge', ...s, await readName(x, 'Merge reference')])
  },
  'magit-notes-merge-commit': async (x) => { await must(x, ['notes', 'merge', '--commit']) },
  'magit-notes-merge-abort': async (x) => { await must(x, ['notes', 'merge', '--abort']) },
  async 'magit-notes-prune'(x) {
    const dry = x.args('magit-notes').includes('--dry-run')
    await must(x, ['notes', 'prune', ...(dry ? ['--dry-run'] : [])])
    if (dry) x.open({ mode: 'process' })
  }
}
