# e2e/tools — 量具、预览器、生成器

**没有断言**,所以不是测试;但**有长期用途**,所以不是 `labs/` 里的一次性草稿。
不进 `npm run e2e:all`(IV8 只抓 `*-probe.mjs`,它们一个都不叫这名字),按需手跑。

## 现有的

| 脚本 | 干什么 | 什么时候要重跑 |
|---|---|---|
| `butler-hanger-frames.mjs` | 量掉落/摆动过程中藤蔓下端与面板顶边的咬合 | **改动画时机之后必须重跑重新取数** —— `bhang__link` 的关键帧数值就是它量出来的,别照面板的关键帧手推(两条曲线在关键帧**之间**的插值不一样,只对齐端点会差 2~3px) |
| `butler-tether-measure.mjs` | 量秘书按钮与抽屉之间的距离/错位 | 改这两者的位置或尺寸后 |
| `butler-crown-preview.mjs` | 在真应用里逐版换上头像藤蔓候选拍图 | 出新候选时 |
| `butler-head-preview.mjs` | 秘书抽屉头部的视觉预览 | 改头部布局时 |
| `butler-tether-preview.mjs` | 「连接装饰」的视觉预览 | 改连接装饰时 |
| `source-icon-preview.mjs` | 四种来源图标在真应用里的样子 | 加/改来源图标时 |
| `titlebar-icon-preview.mjs` | 标题栏图标的视觉对照 | 改标题栏图标时 |
| `butler-vine-gen.py` | 生成三档密度的藤蔓顶篷 SVG | 改藤蔓形状参数时 |
| `butler-crown-gen.py` | 生成绕头像那一株的 SVG(`exec` 复用 vine-gen 的前半段) | 同上 |
| `png-lumamap.py` | 把一张 PNG 压成 ASCII 亮度图 + 三个数 —— **给看不见图片的那一方用**(宿主执行通道的 `artifacts` 2026-10-10 两次都没把图回传) | 在那台 mac / 任何只能回传文本的地方截了图,要判「这一屏是不是白的」时。**答不了布局和字**,那只能人去看 |

## 跑法

从**仓库根**跑:

```
node e2e/tools/butler-hanger-frames.mjs
python3 e2e/tools/butler-vine-gen.py
```

模块引用是 `'../harness.mjs'` / `'../seeds.mjs'`(2026-09-04 迁进来时上提了一层)。
两个 `.py` 用 `os.path.join(HERE, …)` 互相引用,跟着一起搬所以没受影响。

## 为什么单独一档

预览器和量具混在 `e2e/` 顶层的代价是当场兑现过的:2026-09-02 补登记时发现 skin 那组
**六支一个都没在清单里** —— 它们不叫 `*-probe.mjs`,IV8 抓不到、`run-all` 也不跑,
正是 `probes.mjs` 当初要消灭的「只在人记得时跑」。那六支里真有断言的已经改名 + 登记;
剩下这些**本来就没有断言**,塞进自动化只会得到一支永远绿的"测试",那比没有更坏
(`probes.mjs` 对 `manual` 档的原话)。放这儿是把「它不该被自动跑」写进目录结构里,
而不是靠命名巧合。
