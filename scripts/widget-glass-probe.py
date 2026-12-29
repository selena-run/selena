#!/usr/bin/env python3
"""量通知中心里 Selena 小组件卡片的背景色 —— 判断"透了没有"。

判据不是"看起来像玻璃",是**卡片内部的众数色 vs 通知中心面板的众数色**:
两者接近 = 背景被移除(透出面板);卡片明显更白 = 系统垫了不透明白画布。

⚠️ 他是双屏。`screencapture -x a.png b.png` 才会两块都截,只给一个文件名只截主屏 ——
   我在错的那块屏上白测过两轮。这里固定两块都截,再自动挑"右侧有通知中心那一列"的那块。
"""
import subprocess, sys, os
from collections import Counter
from PIL import Image

OUT = ".selena-out/probe"

def shots():
    os.makedirs(OUT, exist_ok=True)
    ps = [f"{OUT}/d1.png", f"{OUT}/d2.png"]
    for p in ps:
        if os.path.exists(p): os.remove(p)
    subprocess.run(["screencapture", "-x"] + ps, check=True)
    return [Image.open(p).convert("RGB") for p in ps if os.path.exists(p)]

def band_modes(im, y0, y1, step=60):
    W, H = im.size
    out = []
    for a in range(y0, y1, step):
        c = Counter()
        for y in range(a, min(a + step, y1), 4):
            for x in range(int(W * 0.83), W - 40, 4):
                c[im.getpixel((x, y))] += 1
        if not c: continue
        col, n = c.most_common(1)[0]
        out.append((a, col, 100 * n // sum(c.values())))
    return out

def stamp(im, tag):
    """把 Selena 卡片 header 那一小条(「今天 vN」)切出来存成 PNG,并打一个指纹。

    ⚠️ 这一步不是装饰。chronod 会保活复用扩展进程、缓存 descriptor、还会从磁盘恢复
       归档好的 timeline —— 「改了没生效」和「改了没用」在屏幕上完全一样。
       没有这个戳,两趟数值相同你分不清是"方案无效"还是"根本没换代码"。
    """
    W, H = im.size
    # 找 Selena 那张卡的上边缘。⚠️ **判据不能跟颜色绑死** —— 这一整套探针存在的意义就是
    # 去换背景色,用"最白的那段"去找卡片,第一次把背景换成红的就当场失灵(落到了底部面板上,
    # 白测一趟)。同理也别用"跟上一段不同":第一处不同是壁纸→电池,会落到电池那张卡上。
    #
    # 跟颜色无关的那个不变量是**版式**:右边这一列自上而下就是 壁纸 → 电池卡 → Selena 卡。
    # 所以按底色把连续的 band 聚成块,丢掉顶上的壁纸,取第 2 块。
    bands = band_modes(im, int(H * 0.12), int(H * 0.95))
    groups, cur = [], None
    for y, c, _ in bands:
        if cur and max(abs(a - b) for a, b in zip(c, cur[1])) < 14:
            cur[2] = y
        else:
            cur = [y, c, y]; groups.append(cur)
    cards = [g for g in groups if g[0] >= 300 and (g[2] - g[0]) >= 120]
    if len(cards) < 2:
        print(f"  [stamp] 右列只分出 {len(cards)} 块卡,认不出 Selena 那张,跳过"); return
    top = cards[1][0]
    # 精确到像素的上边缘:在卡片内部那一列往上找突变。
    g0 = im.convert("L")
    x_probe = int(W * 0.88)
    prev = None
    for y in range(max(0, top - 80), top + 120):
        v = g0.getpixel((x_probe, y))
        if prev is not None and abs(v - prev) > 25:
            top = y; break
        prev = v
    # header 那一行「今天 vN」。窗口给宽一点 —— 早先靠"检测卡片左边缘"去裁,
    # 边缘判定飘了 77px,窗口就整个错开了,打出来一片空白,白测一趟。
    # 宁可多打几列,也不要为了好看去猜边界。
    g = im.convert("L")
    x_from, x_to = int(W * 0.8175), int(W * 0.8175) + 380
    # 二值化的基准取**卡内众数灰度**,不要写死阈值。写死 236 只在白卡上成立,
    # 背景一换成红的(灰度 ~138)整片都过线,打出来是一屏实心井号。
    bg = Counter(g.getpixel((x, y))
                 for y in range(top + 20, top + 110, 3)
                 for x in range(x_from, x_to, 3)).most_common(1)[0][0]
    print(f"  [stamp] 卡片上边缘 y={top} 卡内底色灰度={bg} —— 下面是 header,「今天」后面是版本戳")
    for y in range(top + 20, top + 110):
        line = "".join("#" if abs(g.getpixel((x, y)) - bg) > 28 else "."
                       for x in range(x_from, x_to))
        # 上界不是洁癖:上边缘判定偏早时,头几十行整行都落在**电池那张卡**上(它是
        # (160,159,166),比阈值暗,整行全 `#`),二十几行满屏井号会把 run_on_host 只回传的
        # 输出尾部顶掉,后面的判活信息就全丢了。文字行的黑点占比远不到一半。
        if 1 < line.count("#") < len(line) * 0.5:
            print("   " + line)


CLICK_CLOCK = ('tell application "System Events" to tell application process '
               '"MenuBarAgent" to click menu bar item 1 of group 4 of menu bar 1')

def pick(ims):
    """挑出右侧一列最"花"的那块屏 —— 通知中心开着时那一列颜色种类最多。"""
    best, bestscore = None, -1
    for im in ims:
        W, H = im.size
        c = Counter()
        for y in range(int(H * 0.2), int(H * 0.9), 8):
            for x in range(int(W * 0.84), W - 40, 8):
                c[im.getpixel((x, y))] += 1
        if len(c) > bestscore: best, bestscore = im, len(c)
    return best

def looks_open(im):
    """通知中心开着 = 右侧一列能分出好几段不同底色(壁纸 + 若干张卡)。
    关着的时候底下通常是一整块窗口,整列一个颜色。"""
    W, H = im.size
    cols = {c for _, c, _ in band_modes(im, int(H * 0.12), int(H * 0.95))}
    return len(cols) >= 3

def main():
    import time
    tag = sys.argv[1] if len(sys.argv) > 1 else "?"
    # ⚠️ 必须先关再开。通知中心**开着的时候不会重新合成**已经在屏上的小组件 ——
    #    扩展重画了、归档也重写了,那一屏还是打开那一刻的图。
    #    我在这上面白测了两趟:换了 containerBackground、加了版本戳,屏幕上一个像素没变。
    subprocess.run(["osascript", "-e", 'tell application "System Events" to key code 53'],
                   capture_output=True)
    time.sleep(1.5)
    subprocess.run(["osascript", "-e", CLICK_CLOCK], capture_output=True)
    time.sleep(3)
    ims = shots()
    print(f"显示器: {[im.size for im in ims]}")
    if not looks_open(pick(ims)):
        subprocess.run(["osascript", "-e", CLICK_CLOCK], capture_output=True)
        time.sleep(3)
        ims = shots()
        print("  (第一次没开起来,补点了一次)")
    im = pick(ims)
    W, H = im.size
    stamp(im, tag)
    print(f"== {tag} == 用 {W}x{H} 这块")
    for a, col, pct in band_modes(im, int(H * 0.12), int(H * 0.95)):
        print(f"  y{a:5d} mode={col} {pct:3d}%")

main()
