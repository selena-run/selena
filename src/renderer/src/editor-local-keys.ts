// 编辑器往 localStorage 里存的那两把**按项目分的**钥匙,以及「这个项目上次开的是哪个文件」。
//
// ⚠️ 2026-09-19 提出来的,理由是这两个串**已经被抄了两遍**:editor/index.tsx 里写它们,
// project-strip.ts 的 `projectLocalKeys` 里再抄一遍(项目移出列表时要清干净)。抄错的表现
// 是"删了项目、localStorage 里留一条永远没人认领的记录" —— 没有任何报错,只会慢慢攒。
// `p a`(实现↔测试互跳)进来之后有了第三个读者,所以这回把它收成一处。
//
// ⚠️ **只有这个模块碰 localStorage**;`projectLocalKeys` 那边拿的是纯串构造器,
// 那个文件的文件头写着「Nothing here touches window / localStorage / IPC」,不破它。

/** 这个项目在编辑器里上次打开的文件(**项目相对路径**)。 */
export const editorFileKey = (projectId: string): string => `selena.ed.${projectId}.file`

/** 这个项目的文件树展开了哪几层。 */
export const editorExpandedKey = (projectId: string): string => `selena.ed.${projectId}.expanded`

/** 这个项目里打开过的**项目根之外**的那些文件(绝对路径,新的在前)。见 editor/external-files.ts。 */
export const editorExternalKey = (projectId: string): string => `selena.ed.${projectId}.external`

/** 这个项目里**单个文件**被手动钉过的预览配色(`{ 相对路径: 档位 }`)。见 editor/preview-theme.tsx。 */
export const editorPreviewThemeKey = (projectId: string): string => `selena.ed.${projectId}.previewTheme`

/**
 * 这个项目在编辑器里**上次打开的那个文件**,没有就是 null。
 *
 * ⚠️ 为什么 `p a` 读的是这条而不是编辑器组件里那个 `selected` state:
 *  · 那块 EditorPane 是懒加载 + per-project 常驻的,**右侧面板这次没开过就压根没挂载** ——
 *    而这一记键在任何焦点下都该能按;
 *  · 树上那行 `.ftree__row.is-selected` 只在焦点落在编辑器区域时才算数(见 jump-sites.ts);
 *  · 这把钥匙是 `doOpen` 里**无条件**写的(十几条打开路径的共同漏斗),所以它和那个
 *    state 一样准,而且重启之后还在。
 *
 * 唯一读不到的是"从对话里打开的项目外文件"(绝对路径),`doOpen` 刻意不存它们 ——
 * 那种文件本来也没有"这个项目里的测试"可言。
 */
export function lastOpenedFile(projectId: string): string | null {
  if (!projectId) return null
  try {
    const v = localStorage.getItem(editorFileKey(projectId))
    return v && !v.startsWith('/') ? v : null
  } catch {
    return null
  }
}
