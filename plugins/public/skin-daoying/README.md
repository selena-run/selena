# 倒影外观

纸白和墨蓝两种底色对调:浅色是纸白底压墨蓝,深色是墨蓝底压浅蓝,两档用的是同一批色。没有描边和阴影,
分界靠明度差和实色块;字标是宋体,按钮图标是实块剪影。

装好以后在「设置 → 外观」里选「倒影」。助理头像会换成一张侧脸剪影,不管你选了哪个预设、传没传图。

## 构建

```bash
node scripts/skin-build.mjs plugins/public/skin-daoying   # 单独打这一个
node scripts/build-plugins.mjs --if-stale                 # 连同别的插件一起
```

产物是清单 `skins[].css` 指的 `dist/daoying.css`(不进仓库):

- 源文件 `src/daoying.css` 里的 `url('./…')` 一律内联成 `data:` URI(加载闸只认 `data:`)。
- `src/glyphs/<名字>[@变体].svg` 由构建脚本生成 `svg[data-glyph=…]` 的 mask 规则,接在产物末尾;
  名字表在 `src/shared/glyph-slots.ts`。
- 产物要过加载闸(`src/main/skins/gate.ts`)。`src/main/skins/gate.test.ts` 的「仓库里的外观插件过加载闸」
  在内存里现算产物、逐条过闸。

`npm run dev` 会直接带上这套外观,不用先装。

## 图形

`src/art/brand-mark.svg`、`butler-avatar@{panel,launcher}.svg` 都是单色,填色统一写成 `#000`,CSS 里当 `mask` 用,
颜色跟 `--accent` / `currentColor` 走。

## 图标

`src/glyphs/` 是一套 16×16 的单色实块图标,同样当 mask 用。加新图标照这几条画:

1. 水平、垂直的边落在整数格线上,墙厚和笔画宽取整数(默认 2)。差半格,整条边就是抗锯齿的中间色,看着发虚。
   圆弧和斜边可以用小数。
2. 只用 `fill`,不用 `stroke`。要画「轮廓」就画两条子路径,用 `evenodd` 挖空。
3. 箭头、加号、对勾这类线型图形也要有厚度。
4. 圆角取 0.5~1:边缘是硬的,但不是直角。
5. 画不下就减掉一部分图形,不要加细节。

没画的图标不会消失,照常显示核心的矢量图。

## 改颜色之前

颜色按对比度解出来,大多压着 4.5:1 的线。单独改一支,容易把别的底色上的字压到看不清;每支按哪张底解的,
写在 `src/daoying.css` 对应那一行旁边。代码高亮和图的 token 都是「少一支就整套不用」,要给就给全。
