// ─────────────────────────────────────────────────────────────────────────────
// 「我加过哪些语言」的落盘 —— 设置页那个挑拣单子按下去之后发生的事。
// ─────────────────────────────────────────────────────────────────────────────
//
// 落点是用户层那份 `<userData>/lsp/servers.json` 的 `added` 字段,一串 id。
//
// ## 为什么存 id,不存整条 spec
//
// 存整条的话,今天挑的 Kotlin 会在那个文件里冻结成一份**副本**。明天我们把
// `known.ts` 里 Kotlin 的 `rootMarkers` 补上 `settings.gradle.kts`,或者发现
// argv 写错了改掉 —— 用户那份副本按 §3.2 的「后层盖前层」**赢**,于是他永远用着
// 旧的那条,而且界面上一个字都不会提。那是最难查的一种坏。
//
// 代价是:挑出来的条目**在那个文件里不是一条可读的 spec**,用户想微调它得自己
// 手写一条同 id 的完整条目(那会盖掉我们的)。这个代价是对的 —— 微调是少数,
// 「别静默用着旧版本」是多数。
//
// ## 为什么和用户手写的条目共用同一个文件
//
// 另起一个 `added.json` 能彻底避免"改坏用户手写的东西"。没这么做的理由:
// 设置页那段说明写着「你在 `userData/lsp/servers.json` 和 `<项目>/.selena/lsp.json`
// 里加的」—— 用户照着去看那个文件,却找不到自己刚挑的那几个语言,他会认为没保存上。
// 两份真相分在两个文件里,第一次排查就要多绕一圈。
//
// ⚠️ 共用的代价是**写的时候可能毁掉他手写的东西**,所以下面 `setAdded` 的第一条
//    规矩是:**解析不了就拒绝写**,原样把错误报回去。覆盖掉一份自己看不懂的配置,
//    比不写更坏。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { knownById } from './known'

/** 用户层那份配置的路径。和 `ask.ts` 的 `specsFor` 必须是同一个 —— 写在一处。 */
export function userSpecFile(userDataDir: string): string {
  return join(userDataDir, 'lsp', 'servers.json')
}

/** 读「加过哪些」。文件不在 / 读不动 / 形状不对,一律回空数组(不抛)。 */
export async function readAdded(userDataDir: string): Promise<string[]> {
  const parsed = await readRaw(userDataDir)
  if ('error' in parsed) return []
  return pickAdded(parsed.json)
}

/**
 * 加一条。已经加过了就**原样返回成功**(幂等)——
 * 设置页那个按钮点两下不该变成一个错误。
 *
 * 认不出的 id 要**拒绝**:写进去的话它只会在那个 json 里躺着,设置页刷新后
 * 什么都没多出来,而用户会以为是没保存上。
 */
export async function addServer(userDataDir: string, id: string): Promise<{ ok: boolean; error?: string }> {
  if (knownById([id]).length === 0) {
    return { ok: false, error: `没有叫「${id}」的内置条目 —— 可挑的那张表里没有它` }
  }
  return writeAdded(userDataDir, (cur) => (cur.includes(id) ? cur : [...cur, id]))
}

/**
 * 去掉一条。
 *
 * ⚠️ 只是把它从条目表里拿掉,**不删已经装好的东西**(`<userData>/lsp/<id>/`)。
 *    删了的话,用户点一下「移除」就丢掉了一次几十秒的 npm 下载,而他想要的多半
 *    只是"别在表里占一行"。想真的腾空间是另一件事,得单独有入口。
 */
export async function removeServer(userDataDir: string, id: string): Promise<{ ok: boolean; error?: string }> {
  return writeAdded(userDataDir, (cur) => cur.filter((x) => x !== id))
}

// ── 下面是共用的读改写 ──────────────────────────────────────────────────────────

async function readRaw(userDataDir: string): Promise<{ json: unknown } | { error: string }> {
  const file = userSpecFile(userDataDir)
  let raw: string
  try {
    raw = await readFile(file, 'utf-8')
  } catch (err) {
    // 还没有这个文件是**最常见**的状态(谁都没手写过配置),不是错。
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { json: {} }
    return { error: `读不动 ${file}:${String(err)}` }
  }
  // 空文件(或只有空白)当成空对象 —— 这是编辑器清空后留下的常见状态,
  // 报一个「不是合法 JSON」只会让人困惑。
  if (raw.trim() === '') return { json: {} }
  try {
    return { json: JSON.parse(raw) }
  } catch (err) {
    return { error: `${file} 不是合法 JSON(${(err as Error).message})—— 先把它改好,免得这一下把你写的东西覆盖掉` }
  }
}

function pickAdded(json: unknown): string[] {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return []
  const v = (json as { added?: unknown }).added
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string')
}

async function writeAdded(
  userDataDir: string,
  update: (cur: string[]) => string[]
): Promise<{ ok: boolean; error?: string }> {
  const parsed = await readRaw(userDataDir)
  // ⚠️ 这一支就是这个文件存在的全部理由:**解析不了就不写**。见文件头那段 ⚠️。
  if ('error' in parsed) return { ok: false, error: parsed.error }

  // 最早那版允许顶层直接是一个数组(`[ {id:...}, ... ]`)。那种形状没地方放 `added`,
  // 所以这里把它升成对象形状 —— 原来那个数组原样搬进 `servers`,一条不少。
  const base: Record<string, unknown> = Array.isArray(parsed.json)
    ? { servers: parsed.json }
    : typeof parsed.json === 'object' && parsed.json !== null
      ? { ...(parsed.json as Record<string, unknown>) }
      : {}

  base['added'] = update(pickAdded(parsed.json))

  const file = userSpecFile(userDataDir)
  try {
    await mkdir(dirname(file), { recursive: true })
    // 两格缩进 + 结尾换行:这个文件是**要给人手改的**,写成一行 JSON 等于逼他
    // 先格式化一遍才能动。
    await writeFile(file, JSON.stringify(base, null, 2) + '\n', 'utf-8')
  } catch (err) {
    return { ok: false, error: `写不进 ${file}:${String(err)}` }
  }
  return { ok: true }
}
