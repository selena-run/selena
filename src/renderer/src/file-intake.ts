// ─────────────────────────────────────────────────────────────────────────────
// 「拖 / 贴 / 选进输入框的一批文件,分别落到哪儿」—— 主对话和秘书**共用这一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 由来(2026-08-18):两个输入框原先各写了一段 `onDrop`/`onPaste`,都只调 `readImageFile`。
// 于是**拖一个 .ts 进去什么都不会发生** —— 没有提示、没有报错、chip 也不多一枚,和"应用卡了"
// 长得一模一样。而同一个应用的「+ → 从电脑上传」早就能收文本文件并给出跳过原因。这份模块
// 把三条入口(拖 / 粘 / 对话框)收敛到同一个分类器上,并且**每一个没收下的文件都要有一句话**。
//
// 分工:
//   · 「这个文件该怎么看」由**主进程**判(files:read / files:pick → `PickedFile`)——
//     它读得到字节、判得出二进制、也知道文件在不在当前项目里;
//   · 这里只做两件纯活儿:把 File 分成「有磁盘路径的」和「没有的」,以及把回来的
//     `PickedFile[]` 路由成 图片 / 附件 / 说不清的那些。
//
// ⚠️ 为什么还要留一条"没有磁盘路径"的兜底:从网页(或内嵌预览)里拖一张图过来时,那个 File
//    根本不落盘,`webUtils.getPathForFile` 按文档回 ''。这条路只收图片 —— 一个既没有路径、
//    又不是图片的 File,我们**没有**任何办法判断它是不是文本(渲染层读不到字节以外的信息、
//    也不该在 UI 线程上 readAsText 一个不知道多大的东西),所以照实说一句,不猜。

import { readImageFile } from './chat-log'
import type { Attachment } from './chat-types'
import type { ImageInput } from '../../shared/agent'
import type { PickedFile } from '../../shared/fs'

/** 一批文件收进来之后的落点。`skipped` 是**已经拼成人话的**那几句(文件名 + 原因)。 */
export interface Intake {
  images: ImageInput[]
  atts: Attachment[]
  skipped: string[]
}

const EMPTY: Intake = { images: [], atts: [], skipped: [] }

/** 三个落点合成一个(多条入口的结果拼起来用)。 */
export function mergeIntake(a: Intake, b: Intake): Intake {
  return { images: [...a.images, ...b.images], atts: [...a.atts, ...b.atts], skipped: [...a.skipped, ...b.skipped] }
}

/**
 * `PickedFile[]` → 落点。**纯函数**,单测就测它:
 *   image → 待发送图片;project-file / text → 附件 chip;unsupported → 一句人话。
 */
export function routePicked(picked: PickedFile[]): Intake {
  const out: Intake = { images: [], atts: [], skipped: [] }
  for (const f of picked) {
    if (f.kind === 'image') out.images.push({ mediaType: f.mediaType, dataBase64: f.dataBase64 })
    else if (f.kind === 'project-file') out.atts.push({ kind: 'project-file', path: f.path })
    else if (f.kind === 'text') out.atts.push({ kind: 'upload-text', name: f.name, content: f.content, truncated: f.truncated })
    else out.skipped.push(`${f.name}(${f.reason})`)
  }
  return out
}

/** 这份模块要用到的那一小块 window.api.files —— 单测里替一个假的进来。 */
export interface FilesBridge {
  read: (paths: string[], projectId?: string) => Promise<PickedFile[]>
  pathFor: (file: File) => string
}

/**
 * 拖进来 / 粘进来的一批 File → 落点。
 *
 * @param projectId 这条会话所属的项目(只影响归类:项目内的文件走相对路径引用)。
 *                  秘书不属于任何项目,传 undefined —— 那时项目内文件也会按"外部文本"内联。
 */
export async function intakeFiles(
  files: FileList | File[],
  bridge: FilesBridge,
  projectId?: string
): Promise<Intake> {
  const arr = Array.from(files)
  if (!arr.length) return EMPTY
  // 有磁盘路径的交给主进程(它读字节、判类型、判项目内);没路径的走下面那条只收图片的兜底。
  const paths: string[] = []
  const pathless: File[] = []
  for (const f of arr) {
    const p = bridge.pathFor(f)
    if (p) paths.push(p)
    else pathless.push(f)
  }
  const fromDisk = paths.length ? routePicked(await bridge.read(paths, projectId)) : EMPTY
  return mergeIntake(fromDisk, await intakePathless(pathless))
}

/** 没有磁盘路径的那些:图片收下,其余照实说一句(见文件头的 ⚠️)。 */
async function intakePathless(files: File[]): Promise<Intake> {
  if (!files.length) return EMPTY
  const out: Intake = { images: [], atts: [], skipped: [] }
  const read = await Promise.all(files.map(readImageFile))
  read.forEach((im, i) => {
    if (im) out.images.push(im)
    else out.skipped.push(`${files[i].name || '这个文件'}(不是本机文件,只能收图片)`)
  })
  return out
}

/** 待发送图片的上限(和「从电脑上传」那条路同一个数)。 */
export const IMAGES_CAP = 8
/** 附件 chip 的上限。 */
export const ATTS_CAP = 12

/**
 * 这次拖的是**文件**吗?(拖一段选中的文字、一个链接进来时是 false。)
 *
 * 判 `types` 而不是 `files.length`:dragover 阶段浏览器**刻意不给** files 的内容,
 * `files.length` 在那时恒为 0 —— 照它判的话高亮永远不亮,而 preventDefault 也就不会发生
 * (那个后果很严重,见调用处的 ⚠️)。
 */
export function hasFiles(dt: Pick<DataTransfer, 'types'> | null): boolean {
  return !!dt && Array.from(dt.types).includes('Files')
}

/** 一次拖入之后,该不该出那句提示 —— 一个文件都没收下时**必须**出。 */
export function skipNotice(intake: Intake): string {
  if (!intake.skipped.length) return ''
  const took = intake.images.length + intake.atts.length
  return took > 0 ? `这些文件没能添加:${intake.skipped.join('、')}` : `没能添加:${intake.skipped.join('、')}`
}
