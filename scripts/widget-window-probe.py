#!/usr/bin/env python3
# 量"小组件那个窗口自己"画出来的东西 —— 不依赖通知中心开着。
#
# 为什么不接着用 widget-glass-probe.py:那个是在整屏截图里按版式找卡片,前提是
# 通知中心正开着。而通知中心**没法用脚本打开** —— ControlCenter 的菜单栏额外项
# 不走 AX(`menu bars of process "ControlCenter"` 数量是 0),System Events 的
# `click at {x,y}` 落到的是前台 app 的菜单栏。桌面上摆着的小组件反而随时可量。
#
# 量的是 `screencapture -o -l <windowID>`:只抓这一个窗口自己的画面,带 alpha。
# 判据:**圆角以内的 alpha**。
#   实心卡 → 圆角以内 alpha 全 255(2026-09-16 v13 的基线:(31,31,31) 占 72%);
#   真玻璃 → 圆角以内会出现 alpha < 255,或底色跟着背后的东西走。
import subprocess, sys, os, glob
from collections import Counter
from PIL import Image
import Quartz

OUT = ".selena-out/probe/win"
os.makedirs(OUT, exist_ok=True)
for f in glob.glob(OUT + "/*.png"):
    os.remove(f)

wl = Quartz.CGWindowListCopyWindowInfo(
    Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID)
wins = []
for w in wl:
    b = w.get("kCGWindowBounds", {})
    if w.get("kCGWindowOwnerName") not in ("通知中心", "NotificationCenter"):
        continue
    if b.get("Width", 0) < 100 or b.get("Height", 0) < 60:
        continue
    wins.append((w["kCGWindowNumber"], str(w.get("kCGWindowName") or "-"),
                 int(b["X"]), int(b["Y"]), int(b["Width"]), int(b["Height"])))

print(f"[{sys.argv[1] if len(sys.argv) > 1 else '?'}] 通知中心拥有的窗口 {len(wins)} 个")
for wid, name, x, y, w, h in wins:
    # </dev/null:screencapture 会吃掉 stdin,放在 while read 循环里会把清单读空。
    subprocess.run(["screencapture", "-o", "-x", "-l", str(wid), f"{OUT}/{wid}.png"],
                   stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    p = f"{OUT}/{wid}.png"
    if not os.path.exists(p):
        print(f"  {wid} {name}: 抓不到"); continue
    im = Image.open(p).convert("RGBA")
    W, H = im.size
    px = [im.getpixel((x2, y2)) for y2 in range(6, H - 6, 3) for x2 in range(6, W - 6, 3)]
    # 圆角以外那一圈也在采样里,所以"有没有 alpha<255"要按**中央区域**判,不看四角。
    cx0, cy0, cx1, cy1 = W // 4, H // 4, W * 3 // 4, H * 3 // 4
    mid = [im.getpixel((x2, y2)) for y2 in range(cy0, cy1, 3) for x2 in range(cx0, cx1, 3)]
    a_mid = [q[3] for q in mid]
    top = Counter(q[:3] for q in mid).most_common(3)
    print(f"  [{wid}] {name}  {W}x{H} @({x},{y})")
    print(f"        中央区 alpha: 最小={min(a_mid)} 非满={sum(1 for v in a_mid if v < 255) * 100 / len(a_mid):.1f}%"
          f"   全窗 alpha 最小={min(q[3] for q in px)}")
    print(f"        中央区前三色 {[(c, n * 100 // len(mid)) for c, n in top]}")
    if "Selena" in name:
        g = im.convert("L")
        base = Counter(g.getpixel((x2, y2)) for y2 in range(20, H - 20, 3)
                       for x2 in range(20, W - 20, 3)).most_common(1)[0][0]
        print(f"        ── 版本戳(卡片顶部,底色灰度 {base}):")
        for y2 in range(24, 110, 3):
            line = "".join("#" if abs(g.getpixel((x2, y2)) - base) > 45 else "."
                           for x2 in range(24, 430, 2))
            if 2 < line.count("#") < len(line) * 0.7:
                print("        " + line)
