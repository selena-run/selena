// ─────────────────────────────────────────────────────────────────────────────
// 「把应用里已经看得见的一个文件,拖进输入框」—— 拖出端和收下端共用的这一小份约定。
// ─────────────────────────────────────────────────────────────────────────────
//
// 由来(2026-08-19):输入框已经能收**从 Finder 拖进来**的文件(file-intake.ts),但应用自己
// 那两处天天在看的文件名 —— 左边代码面板的文件树、会话里工具卡/⛁ 清单上的路径 —— 一个都
// 拖不动。想让 AI 看某个文件,只能回头去 @ 一遍或者手打路径。
//
// ## 为什么载荷是**绝对路径**,而不是「项目 id + 相对路径」
//
// 因为这样一来内部拖拽就不是第四条入口,而是**同一条**:`files:read` 收绝对路径,主进程照旧
// 判类型、判在不在目标项目里(见 files-ipc.ts)。于是白拿三件事:
//   · 拖项目里的 .png 进去会变成**待发送图片**(多模态),而不是一句路径 —— 和从 Finder 拖
//     同一个文件的结果一模一样,不用在两条路上各写一遍分类逻辑;
//   · 跨项目拖(左边开着 A 项目的代码,输入框属于 B 项目)自动落到"外部文本内联"那一支,
//     而不是把 A 的相对路径写进 B 的对话 —— 那种错 AI 只会回一句"文件不存在";
//   · 二进制 / 超大 / 文件夹照旧有一句人话,不静默丢掉。
// 代价是拖出端必须先把路径拼成绝对的(见 absFilePath),拼不出来就取消这次拖拽。
//
// ## 为什么要自定义 MIME,而不是复用 'Files'
//
// `DataTransfer` 的 'Files' 那一格只有真正的 OS 拖放才填得上(渲染层造不出 File 对象,更造不
// 出磁盘路径),而 dragover 阶段浏览器**刻意不给** getData —— 只有 `types` 读得到。所以判据
// 只能是"types 里有没有我们这一格",这也正是高亮和 preventDefault 的依据。

/** 应用内部这一次拖的是文件。值是 {@link FileDragPayload} 的 JSON。 */
export const FILE_DRAG_MIME = 'application/x-selena-file'

/** 拖着的那批文件。只有绝对路径 —— 理由见文件头。 */
export interface FileDragPayload {
  paths: string[]
}

/** 已经是绝对路径了吗。本应用只在 macOS 上跑,渲染层各处也都用 `/` 拼路径(见文件树的 rel)。 */
function isAbs(p: string): boolean {
  return p.startsWith('/')
}

/**
 * 一个可能是相对的路径 → 绝对路径。拼不出来时返回**空串**(调用处据此取消拖拽)。
 *
 * `root` 是这条会话 / 这个面板所属项目的绝对根。为什么会有相对路径:会话里那些路径是
 * **模型写进工具入参的那一串** —— 多数是绝对的,但相对路径完全合法(同 turn-changes 的
 * samePath 那条注释)。附件 chip 上的则**一定**是相对的(它就是按项目相对路径存的)。
 */
export function absFilePath(p: string, root: string): string {
  if (!p) return ''
  if (isAbs(p)) return p
  if (!root) return ''
  return `${root.replace(/\/+$/, '')}/${p}`
}

/**
 * 拖出端:把一批路径写进这次拖拽。
 *
 * 两档,取决于拼不拼得出绝对路径:
 *   · 拼得出 ⇒ 写自定义 MIME(附件那条正路)+ 一份 text/plain;
 *   · 一条都拼不出(相对路径 + 不知道项目根)⇒ **只**写 text/plain,于是拖进输入框是往正文
 *     插一行相对路径。降级而不是取消,是因为"纹丝不动"在界面上和"应用卡了"一模一样,而这行
 *     相对路径对模型其实是能用的(它就在项目 cwd 里跑)。
 *
 * @returns false = 一个非空路径都没有,这次拖拽没有任何意义。调用处**必须**
 *          `preventDefault()` 取消掉,别让人拖出一个什么都做不了的影子。
 */
export function startFileDrag(dt: DataTransfer, paths: readonly string[]): boolean {
  const kept = paths.filter((p) => !!p)
  if (!kept.length) return false
  const abs = kept.filter(isAbs)
  if (abs.length) {
    const payload: FileDragPayload = { paths: abs }
    dt.setData(FILE_DRAG_MIME, JSON.stringify(payload))
  }
  // text/plain 首先是给**这个应用之外**的落点用的(终端、别的编辑器、另一个 App 的输入框);
  // 上面那一格在时,我们自己的输入框永远先认它,所以 textarea 不会多插一行路径 —— 收下端
  // 认出内部拖拽后就 preventDefault 了。上面那一格缺席时,这一行就是降级后的全部内容。
  dt.setData('text/plain', (abs.length ? abs : kept).join('\n'))
  // 拖文件是"再引用一次",不是"移走"。不写这句的话光标会显示成移动箭头。
  dt.effectAllowed = 'copy'
  return true
}

/**
 * 收下端:这次拖的是应用内部的文件行吗。
 *
 * 判 `types` 而不是 getData —— dragover 阶段读不到内容(见文件头),而高亮和 preventDefault
 * 恰恰只发生在那个阶段。
 */
export function hasInternalFileDrag(dt: Pick<DataTransfer, 'types'> | null): boolean {
  return !!dt && Array.from(dt.types).includes(FILE_DRAG_MIME)
}

/** 收下端:读回那批绝对路径。不是内部拖拽 / 载荷坏了 ⇒ 空数组(照旧走别的分支,不抛)。 */
export function readFileDrag(dt: Pick<DataTransfer, 'getData'> | null): string[] {
  if (!dt) return []
  const raw = dt.getData(FILE_DRAG_MIME)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    const paths = (parsed as { paths?: unknown }).paths
    if (!Array.isArray(paths)) return []
    return paths.filter((p): p is string => typeof p === 'string' && isAbs(p))
  } catch {
    return []
  }
}
