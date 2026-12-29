// ─────────────────────────────────────────────────────────────────────────────
// 一张 `run_on_host` 工具卡 → 「验证文件」那一档该落在哪儿。RENDERER ONLY,纯函数。
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 为什么读 `detail` 而不是 `hostRun` ──────────────────────────────────────────
//   `ChatItem.hostRun` 是**瞬时**字段(`sealLog` 存盘/读盘都剥掉,见 chat-types.ts)。
//   入口挂在它上面的话,刷新一次窗口,昨天那趟宿主执行的卡上就什么都没有了 —— 而"回头
//   去看上一次跑出来的产物"恰恰是这个入口最常被用到的时候。
//   `detail` = `prettyJson(input)`(permission-core.ts,**不截断**),它跟着会话一起落盘。
//
// ── 为什么拿 glob 当路径用是安全的 ──────────────────────────────────────────────
//   这里产出的 `dir`/`file` 只喂两个地方:文件树的展开集(认不出来的路径 = 没有那个节点,
//   画面上什么都不发生)和 `verify.read`(main/verify-ipc.ts 的 `relInMirror` 挡绝对路径、
//   `safeResolve` 挡 `..`)。所以**越界在下游是封死的**,这里只需要不产出一眼就知道没用的
//   东西。即便如此,绝对路径和带 `..` 的照样在这儿滤掉:让它们流下去只会换来一次静默的空枪。
//
// ── glob 命中好几个时,故意不替他挑 ─────────────────────────────────────────────
//   `["e2e/shots/*.png"]` 后面可能是五张图。随便开第一张 = 替人做了一个他没做的选择,而且
//   从画面上看不出来还有另外四张。所以那种情况只把 `e2e/shots` 展开,让他自己挑。

/** 「验证」那一档该停在哪儿。 */
export interface VerifyTarget {
  /** 要展开到的目录(相对镜像根)。`''` = 镜像根本身。 */
  dir: string
  /** **确定**是哪一个文件时才有。glob 没收敛到唯一一个时刻意缺席 —— 见文件头第三段。 */
  file?: string
}

/** glob 元字符。`{a,b}` 不在里面:采集那头(host-exec-artifacts.ts)用的是 `*` `?` `[]` 三种。 */
const GLOBBY = /[*?[\]]/

/** 明显没法用的相对路径:空、绝对、含 `..` 段。见文件头第二段。 */
function usable(p: string): boolean {
  if (!p || p.startsWith('/')) return false
  return !p.split('/').includes('..')
}

/** `a/b/c` → `a/b`;顶层的 `c` → `''`(= 镜像根)。 */
function parentOf(p: string): string {
  const at = p.lastIndexOf('/')
  return at <= 0 ? '' : p.slice(0, at)
}

/**
 * 一条 artifacts glob → 落点。
 *
 * 没有元字符 ⇒ 它就是一个具体文件,连它的父目录一起给(树要展开到那儿才看得见它)。
 * 有元字符 ⇒ 砍到**第一个**带元字符的那一段之前(`a/b/* /*.png` → `a/b`);`**` 同理。
 */
function targetOf(glob: string): VerifyTarget {
  if (!GLOBBY.test(glob)) return { dir: parentOf(glob), file: glob }
  const parts = glob.split('/')
  const at = parts.findIndex((s) => GLOBBY.test(s))
  return { dir: parts.slice(0, at).join('/') }
}

/**
 * 这张卡的入参 JSON → 落点。`null` = 没有任何线索,调用方就停在镜像根。
 *
 * ⚠️ 解析失败一律 `null`,**不抛**:`detail` 在老会话记录里可能是别的形状(或者压根没有),
 *    而为了一个"跳得更准一点"的便利把整条时间线渲染炸掉,是把小问题换成大问题。
 */
export function verifyTargetFromInput(detail: string | undefined): VerifyTarget | null {
  if (!detail) return null
  let input: unknown
  try {
    input = JSON.parse(detail)
  } catch {
    return null
  }
  if (!input || typeof input !== 'object') return null
  const raw = (input as Record<string, unknown>)['artifacts']
  if (!Array.isArray(raw)) return null
  const first = raw.find((s): s is string => typeof s === 'string' && usable(s))
  if (first === undefined) return null
  const t = targetOf(first)
  // `{ dir: '' }` 且没有文件 = 「镜像根」= 和没有线索同义。回 null,调用方只需处理一种"没落点"。
  return t.dir === '' && !t.file ? null : t
}
