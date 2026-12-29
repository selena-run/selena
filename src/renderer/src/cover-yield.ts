// 铺在主区上的那几块(草稿纸、待办、magit、批量编辑)把对话和右侧面板都盖在底下。盖着的时候有两件事不能做:
//
//   ① 悄悄在底下打开一个文件、换一个标签 —— 眼前什么都没变,看着像没按到,接着打的字还可能进到看不见的
//      代码里。真要落到那边去,铺满的先收起({@link coversToShut})。helm 里上下移动只是看一眼,不算落。
//   ② 拿底下那个看不见的文件动手(存、删、改名、复制它的路径)。人说的「这个文件」是眼前这一块,而它
//      不是文件({@link coverAtHand})。
//
// 半屏的草稿纸两件都不算盖着:旁边的对话或右侧看得见。只有光标就在纸上时,手上的才是它。

export type Cover = 'scratch' | 'agedit' | 'tasks' | 'magit'

/** 此刻开着哪几块。 */
export interface Covers {
  scratch: 'full' | 'half' | null
  agedit: boolean
  tasks: boolean
  magit: boolean
}

/** 草稿纸占半边还是整张,只有它自己记着,看它画成了哪样。 */
export const paperIsHalf = (): boolean => document.querySelector('.scratch.is-left, .scratch.is-right') !== null

/**
 * 要露出底下的对话 / 右侧,得收起哪几块(叠着的一起收)。
 * `'stuck'` = 批量编辑开着:改到一半的字只活在它里头,不能顺手收掉,那就别往底下去。
 */
export function coversToShut(c: Covers): Exclude<Cover, 'agedit'>[] | 'stuck' {
  if (c.agedit) return 'stuck'
  const out: Exclude<Cover, 'agedit'>[] = []
  if (c.scratch === 'full') out.push('scratch')
  if (c.tasks) out.push('tasks')
  if (c.magit) out.push('magit')
  return out
}

/**
 * 「手上这个」说的是哪一块盖着的;都不是(说的是底下看得见的那个文件)就 null。`layer` = 焦点在哪一层。
 *
 * 光标不在里头也可能是它:焦点停在终端里、或者没处可落时,铺满的那一块照样挡着底下那个文件。
 */
export function coverAtHand(layer: string, c: Covers): Cover | null {
  if (c.scratch && layer.startsWith('scratch')) return 'scratch'
  if (layer === 'agedit' || layer === 'tasks' || layer === 'magit') return c[layer] ? layer : null
  if (c.agedit) return 'agedit'
  if (c.tasks) return 'tasks'
  if (c.magit) return 'magit'
  return c.scratch === 'full' ? 'scratch' : null
}

export const NOT_A_FILE_HERE = '眼前这一块不是文件'

/** ⌥M f s / ⌃X ⌃S 说的是眼前这一块时怎么答。草稿纸和批量编辑有自己的「存」,不归这句。 */
export const savedAsYouGo = (cover: 'tasks' | 'magit'): string =>
  cover === 'tasks' ? '待办改了就存,不用按' : `${NOT_A_FILE_HERE},没东西可存`
