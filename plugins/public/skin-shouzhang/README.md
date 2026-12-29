# 手账外观

纸色底、粉彩马克笔、细墨线、手写题注;深色模式是深紫底上的糖果色。有浅色和深色两档。

装好以后在「设置 → 外观」里选「手账」。界面图标垫一层错位的马克笔底,文件树默认用 Catppuccin 图标,
md 里的 d2 图画成手绘线条。

## 构建

```bash
node scripts/skin-build.mjs plugins/public/skin-shouzhang   # 单独打这一个
node scripts/build-plugins.mjs --if-stale                   # 连同别的插件一起
```

产物是清单 `skins[].css` 指的 `dist/shouzhang.css`(不进仓库):

- 源文件 `src/shouzhang.css` 里的 `url('./…')` 一律内联成 `data:` URI(加载闸只认 `data:`)。
- 产物要过加载闸(`src/main/skins/gate.ts`)。`src/main/skins/gate.test.ts` 的「仓库里的外观插件过加载闸」
  在内存里现算产物、逐条过闸。

`npm run dev` 会直接带上这套外观,不用先装。

## 字体

`src/fonts/xiaolai-gb2312.woff2` 是小赖字体(Xiaolai SC)的 GB2312 子集,SIL OFL 1.1,授权原文在
`licenses/OFL-xiaolai.txt`。构建时内联进产物 —— 产物约 2MB,大头就是它(加载闸上限 4MB)。
重新子集化(换字表 / 升上游版本)用 `tools/subset-font.py`,用法写在它的文件头里。

## 图形与马克笔底

- `src/art/brand-mark.*`、`brand-vine.*`、`butler-avatar.*`:每样明暗各一份,按 `data-theme` 切 `background`。
- 马克笔底不是换图:核心的 `<Multi>` 给一批图标垫了一层 `.glyph--mk`(默认 `display:none`),这套外观把它亮出来、
  按 `data-tone` 着色。哪些图标带这层、语义色表在哪,见核心 `ui-shared.tsx` 的 `Svg` / `Multi` 头注和
  `glyphs.tsx` 的 `TONE`。

## 深色的颜色是联动解出来的

`src/shouzhang.css`「夜篇·糖果」那一段的颜色按对比度联动解出来。终端、代码高亮和图的 token 必须是字面 hex
(`color-mix()` 读出来会变成 `color(srgb …)`,JS 侧的主题不认)。单独手改一支颜色,容易把别的底色上的字压到看不清,
改完要把压在它上面、下面的几组对比度重新算一遍。

## 测试

- `src/tools/shouzhang-tl.test.ts`:基座每一档时间线节点状态,这套外观里都有对应规则。
- `src/tools/ctp-icons.test.ts`:每个 `--ctp-*` 都改写了线色和马克笔色。
- `src/tools/brand.test.ts`:题注填了名字 / 没填名字两种情况。

都按路径读核心的 `styles.css` 和图标 JSON,不 import 核心。
