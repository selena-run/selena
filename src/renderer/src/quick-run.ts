// **跑手上这个文件**(⌥M x x)—— 问主进程要那条命令(main/quickrun.ts),交给 App 去跑。
// 选中了代码就只跑选中的那段。

import { baseName } from './ui-shared'
import { message } from './echo'
import type { FileAtHand } from './app-commands'
import type { MergedCommand } from '../../shared/run-commands'

export interface QuickHost {
  projectId: string
  projectDir: string
  /** 右侧开着的那几份里有没存的就存上。false = 有一份没存上,已经说过了。 */
  saveOpen: () => Promise<boolean>
  /** 从头跑:还在跑的那次先停掉。要先确认的,这一下只问。 */
  runNow: (cmd: MergedCommand) => void
}

/** `code` = 选中的那段,没选中是 null。 */
export async function quickRun(f: FileAtHand, code: string | null, h: QuickHost): Promise<void> {
  const name = baseName(f.path)
  if (f.isDir) return message('这是个目录 —— 把光标放到要跑的文件上')
  if (f.root !== h.projectDir || f.path.startsWith('/')) return message(`「${name}」不是这个项目里的文件,跑不了`)
  // 选中的那段是从屏幕上拿走的,存不存盘都一样。
  if (code === null && !(await h.saveOpen())) return
  const r = await window.api.run.quick(f.path, code, h.projectId).catch(() => null)
  if (!r) return message(`「${name}」没跑起来`)
  if ('cmd' in r) return h.runNow(r.cmd)
  const ext = /[^.](\.[^.]+)$/.exec(name)?.[1]
  message(
    {
      'no-project': '先选一个项目',
      'bad-path': `「${name}」不是这个项目里的文件,跑不了`,
      'unknown-ext': ext ? `不知道 ${ext} 文件拿什么跑` : `「${name}」没有扩展名,看不出拿什么跑`,
      'no-region': `${ext} 只能整个文件跑 —— 取消选中再按一次`,
      'too-long': '选中的太长了 —— 取消选中,跑整个文件'
    }[r.error]
  )
}
