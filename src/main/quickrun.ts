// **跑手上这个文件**(⌥M x x)—— 按扩展名拼一条命令,交给「跑一条命令」那条路(run-ipc.ts)。
// MAIN PROCESS ONLY.
//
// 哪种文件拿什么跑照 Emacs 的 quickrun,三处不同:python 叫 python3(mac 上没有 python);
// 编译出来的东西放临时目录、跑完收走;ts 先找项目自己装的 tsx,没有就让 node 直接跑 ——
// 原版的 tsc 要全局装,还会在源码旁边留一个 .js。
//
// 命令要经三种 shell 的手(人自己的 $SHELL,可能是 fish;节点上的 bash;再套一层 ssh),所以外面只留
// 「一个程序 + 几个引好的词」,带分支、带变量的都收进 `sh -c '…'`,里头不出现单引号。

import type { MergedCommand } from '../shared/run-commands'
import { classify, KIND_INFO } from '../shared/run-commands'
import type { QuickRunError } from '../shared/api/run'
import { shQuote } from './tree-migrate'

/** 选中的那段最长这么多字节。它要整个写进命令行。 */
const MAX_CODE = 64 * 1024

/** `script` 收在 `sh -c` 里,`arg` 是里头的 `$1`。 */
const inSh = (script: string, arg: string): string => `sh -c '${script}' sh ${arg}`

/** 选中的那段拿到手:编成 base64 就没有一个字要引。 */
const CODE = '"$(printf %s "$1" | base64 --decode)"'

/** 从文件所在目录往上找项目里装的 tsx,没有再看全局的。 */
const TSX = 'd=$PWD; until [ -x "$d/node_modules/.bin/tsx" ] || [ "$d" = / ]; do d=$(dirname "$d"); done; PATH="$d/node_modules/.bin:$PATH"; '
/** node 自己会跑 ts(22.6 起),只是语法里那几样要生成代码的(enum)不认。 */
const NODE_TS = 'exec node --experimental-strip-types --no-warnings'

/** 编译、跑、把编出来的收走。`compile` 里 `$1` 是源文件,`$d/a` 是产物。 */
const compiled = (compile: string) => (file: string) =>
  inSh(
    `d=$(mktemp -d) || exit 1; clean() { rm -f "$d/a"; rmdir "$d"; }; trap clean EXIT; trap "exit 130" INT TERM HUP; ${compile} && "$d/a"`,
    file
  )

interface Runner {
  exts: string
  /** `file` 已经引好了,从文件所在目录写起(`./a.py`)。 */
  whole: (file: string) => string
  /** 只跑选中的那段。没有 = 这种语言一段跑不起来。 */
  part?: (code: string) => string
  /** 选中的那段先收拾一下。 */
  tidy?: (code: string) => string
}

const plain = (program: string) => (file: string) => `${program} ${file}`
const part = (program: string) => (code: string) => inSh(`exec ${program} ${CODE}`, code)

/** 选中的一段常整个缩进着,python 不认:去掉每行都有的那几格。 */
function dedent(code: string): string {
  const lines = code.split('\n')
  const pads = lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0])
  let pad = pads[0] ?? ''
  for (const p of pads) while (!p.startsWith(pad)) pad = pad.slice(0, -1)
  return pad ? lines.map((l) => l.slice(l.startsWith(pad) ? pad.length : 0)).join('\n') : code
}

const RUNNERS: readonly Runner[] = [
  { exts: 'py', whole: plain('python3'), part: part('python3 -c'), tidy: dedent },
  { exts: 'js cjs', whole: plain('node'), part: part('node -e') },
  { exts: 'mjs', whole: plain('node'), part: part('node --input-type=module -e') },
  {
    exts: 'ts mts cts',
    whole: (f) => inSh(`${TSX}command -v tsx >/dev/null && exec tsx "$1"; ${NODE_TS} "$1"`, f),
    part: (c) => inSh(`${TSX}command -v tsx >/dev/null && exec tsx -e ${CODE}; ${NODE_TS} --input-type=module-typescript -e ${CODE}`, c)
  },
  // 头一行点了 zsh 的给 zsh,别的都给 bash —— 它也跑得了写给 sh 的。
  { exts: 'sh', whole: (f) => inSh('case "$(head -n 1 "$1")" in "#!"*zsh*) exec zsh "$1";; esac; exec bash "$1"', f), part: part('bash -c') },
  { exts: 'bash', whole: plain('bash'), part: part('bash -c') },
  { exts: 'zsh', whole: plain('zsh'), part: part('zsh -c') },
  { exts: 'fish', whole: plain('fish'), part: part('fish -c') },
  { exts: 'rb', whole: plain('ruby'), part: part('ruby -e') },
  { exts: 'php', whole: plain('php'), part: part('php -r') },
  { exts: 'pl', whole: plain('perl'), part: part('perl -e') },
  { exts: 'lua', whole: plain('lua'), part: part('lua -e') },
  { exts: 'r', whole: plain('Rscript --vanilla'), part: part('Rscript --vanilla -e') },
  { exts: 'jl', whole: plain('julia'), part: part('julia -e') },
  { exts: 'ex exs', whole: plain('elixir'), part: part('elixir -e') },
  { exts: 'awk', whole: plain('awk -f') },
  { exts: 'tcl', whole: plain('tclsh') },
  { exts: 'hs', whole: plain('runghc') },
  { exts: 'dart', whole: plain('dart') },
  { exts: 'groovy', whole: plain('groovy') },
  { exts: 'scala', whole: plain('scala') },
  { exts: 'swift', whole: plain('swift') },
  { exts: 'java', whole: plain('java') },
  { exts: 'zig', whole: plain('zig run') },
  { exts: 'applescript scpt', whole: plain('osascript') },
  // 测试文件单独编不过,跑它所在的那个包。
  { exts: 'go', whole: (f) => (/_test\.go'?$/.test(f) ? 'go test .' : `go run ${f}`) },
  { exts: 'c', whole: compiled('cc -o "$d/a" "$1"') },
  { exts: 'cc cpp cxx', whole: compiled('c++ -o "$d/a" "$1"') },
  { exts: 'rs', whole: compiled('rustc -o "$d/a" "$1"') }
]

const BY_EXT = new Map(RUNNERS.flatMap((r) => r.exts.split(' ').map((ext) => [ext, r] as const)))

/** 扩展名(小写,不带点)。没有的是空串。 */
const extOf = (name: string): string => (/[^.]\.([^.]+)$/.exec(name)?.[1] ?? '').toLowerCase()

/** 项目里的一个文件:从项目根写起,不往外走。 */
function inProject(rel: unknown): rel is string {
  return typeof rel === 'string' && !!rel && rel.length <= 4096 && !/^[/~]|[\0\r\n]/.test(rel) && !rel.split('/').some((s) => s === '..' || s === '')
}

/** 跑 `rel` 这个文件;给了 `code` 就只跑那一段(在同一个目录里)。 */
export function quickCommand(rel: unknown, code: unknown): MergedCommand | { error: QuickRunError } {
  if (!inProject(rel)) return { error: 'bad-path' }
  const at = rel.lastIndexOf('/')
  const [cwdRel, name] = [rel.slice(0, Math.max(at, 0)), rel.slice(at + 1)]
  const runner = BY_EXT.get(extOf(name))
  if (!runner) return { error: 'unknown-ext' }
  const base = { source: 'custom', name, cwdRel, doc: '', labelLocked: true, kind: 'other', pinned: false, hidden: false, missing: false, isNew: false } as const
  if (typeof code === 'string') {
    if (!runner.part) return { error: 'no-region' }
    const bytes = Buffer.from(runner.tidy?.(code) ?? code)
    if (bytes.length > MAX_CODE) return { error: 'too-long' }
    const exec = runner.part(bytes.toString('base64'))
    return { ...base, id: `quick::${rel}#sel`, exec, body: code, label: `${name} 选中的那段`, target: 'nonprod', confirm: false }
  }
  // `./` 顶在前头:名字以 `-` 打头的不会被当成选项。
  const exec = runner.whole(shQuote(`./${name}`))
  // 名字写着 deploy-prod 的,和工具条上同名的命令一样先问一句。
  const { kind, target } = classify({ name: name.slice(0, name.lastIndexOf('.')), body: '' })
  const policy = KIND_INFO[kind].confirm
  const confirm = policy === 'always' || (policy === 'prod-only' && target === 'prod')
  return { ...base, id: `quick::${rel}`, exec, body: exec, label: name, target, confirm }
}

/** 每个项目最近跑过的,重跑、停都按 id 来找。只在内存里,多了丢最早的。 */
const recent = new Map<string, Map<string, MergedCommand>>()
const KEEP = 50

export function rememberQuick(projectId: string, cmd: MergedCommand): void {
  const mine = recent.get(projectId) ?? new Map<string, MergedCommand>()
  recent.set(projectId, mine)
  mine.delete(cmd.id)
  mine.set(cmd.id, cmd)
  if (mine.size > KEEP) mine.delete(mine.keys().next().value!)
}

export const quickOf = (projectId: string, id: string): MergedCommand | undefined => recent.get(projectId)?.get(id)
