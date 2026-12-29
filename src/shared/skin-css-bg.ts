// 一套皮的 CSS 里,浏览器最终会取到的 `--bg` —— 两处共用,保证判据只有一份:
//   · `renderer/src/styles.lint.test.ts`:内置皮的 `bootBg` 和 CSS 逐个一致;
//   · `main/skins/gate.ts` 的加载闸 G4:插件皮的 `bootBg` 和它自己的 CSS 一致。
// 方案见 设计文档 §5.4。纯字符串函数,不 import 任何东西。
//
// 四级层叠(不是猜的,是层叠 + 加载顺序算出来的):
//
//   ① `:root[data-skin='<id>'][data-theme='dark']`(皮自己的 CSS)= (0,3,0)
//   ② `:root[data-skin='<id>']`(皮自己的 CSS)                   = (0,2,0)
//   ③ `:root[data-theme='dark']`(styles.css)                     = (0,2,0)
//   ④ `:root`(styles.css)                                       = (0,1,0)
//
// ⚠️ ② 和 ③ **特指度相等**,② 赢只是因为皮的 CSS 排在 styles.css 后面(内置皮靠 main.tsx 的
//    import 顺序,插件皮靠注入的 `<style>` 挂在 `<head>` 末尾)。③④ 由调用方给(`base`):
//    lint 测试从 styles.css 里解,主进程直接用 selena 那份 `bootBg`(selena.css 不覆盖 `--bg`,
//    所以它就是 ③④ 的值,这一点由 lint 测试那条断言钉着)。

/** 把块注释换成等长空白(保住行号和下标)。 */
export function blankCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

/** `src[open]` 是 `{`,返回到配平的 `}` 为止的内文。配不平就取到结尾。 */
function innerOf(src: string, open: number): string {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i)
  }
  return src.slice(open + 1)
}

/**
 * 某个选择器块里的 `--bg`。扫**所有**同名块取最后一个(同选择器同特指度,浏览器取最后那条)。
 * 找不到返回 undefined 不报错 —— 一套皮完全可以不覆盖 `--bg`,那它该落回下一级。
 * `css` 要先去掉注释(`blankCssComments`)。
 */
export function bgInBlock(css: string, sel: string): string | undefined {
  let out: string | undefined
  for (let at = css.indexOf(sel); at >= 0; at = css.indexOf(sel, at + 1)) {
    const inner = innerOf(css, css.indexOf('{', at))
    out = inner.match(/(?:^|[;{])\s*--bg\s*:\s*([^;]+)/)?.[1].trim() ?? out
  }
  return out
}

/**
 * 皮 `id` 在明 / 暗态下最终的 `--bg`。`skinCss` 要先去掉注释;`base(dark)` 给 ③④ 两级的结果。
 * 选择器按**字面**匹配(单引号、`{` 前一个空格),和 G1 要求的写法一致。
 */
export function resolveSkinBg(skinCss: string, id: string, dark: boolean, base: (dark: boolean) => string | undefined): string | undefined {
  return (
    (dark ? bgInBlock(skinCss, `:root[data-skin='${id}'][data-theme='dark'] {`) : undefined) ??
    bgInBlock(skinCss, `:root[data-skin='${id}'] {`) ??
    base(dark)
  )
}
