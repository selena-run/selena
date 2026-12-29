#!/usr/bin/env python3
"""把一张 PNG 压成一幅 ASCII 亮度图,**给看不见图片的那一方用**。

━━ 为什么要有这个东西 ━━

`mcp__selena_host__run_on_host` 的 `artifacts` 参数号称"图片直接给你看",但 2026-10-10
在那台 mac 上取模拟器截图时**两次都没回传**(146KB 原图、sips 缩到 13.6KB 的小图,
都只回了 `ls -l` 的那一行,没有图)。而把 PNG base64 运回去要烧掉五万 token,
看完还是只有一堆字符。

于是改成:**在有图的那一侧把图读了,只把结论运回来**。这个脚本回答的是
「这一屏到底有没有东西」——「常白屏」正是要验的那一类问题,而它恰好不需要看清细节:

    亮度 min/max/avg = 92 255 252
    不同亮度档位数 = 7        ← 1 档 ⇒ 整屏一个颜色 = 白屏/纯色

⚠️ 它**答不了**「布局对不对、字好不好看」。那种问题只能人去看那张图。
   别拿 20×40 的亮度格去判断间距 —— 一格就是几十个像素。

━━ 为什么不用 PIL / ImageMagick ━━

那台 mac 上有没有装是碰运气,而"这一趟跑不起来"和"这一屏是白的"在输出里长得太像。
标准库的 zlib 够用:PNG 的 IDAT 就是 zlib 流,解完按 5 种 filter 还原扫描线即可。
只支持 **8 位、非交错、RGB/RGBA** —— `simctl io screenshot`、Playwright 截图都是这一类,
不是的话直接 assert 炸掉,不猜。

    python3 e2e/tools/png-lumamap.py shot.png [列数] [行数]
"""

import struct
import sys
import zlib

RAMP = ' .:-=+*#%@'


def load(path):
    d = open(path, 'rb').read()
    assert d[:8] == b'\x89PNG\r\n\x1a\n', f'{path} 不是 PNG'
    i, idat = 8, b''
    w = h = bd = ct = il = None
    while i < len(d):
        ln = struct.unpack('>I', d[i:i + 4])[0]
        typ, body = d[i + 4:i + 8], d[i + 8:i + 8 + ln]
        i += 12 + ln
        if typ == b'IHDR':
            w, h, bd, ct, _, _, il = struct.unpack('>IIBBBBB', body)
        elif typ == b'IDAT':
            idat += body
        elif typ == b'IEND':
            break
    assert bd == 8 and il == 0 and ct in (2, 6), f'只支持 8 位非交错 RGB/RGBA,这张是 bd={bd} ct={ct} il={il}'
    ch = 3 if ct == 2 else 4
    raw = zlib.decompress(idat)
    stride = w * ch
    out = bytearray(h * stride)
    prev = bytearray(stride)
    k = 0
    for y in range(h):
        f = raw[k]
        k += 1
        line = bytearray(raw[k:k + stride])
        k += stride
        # filter 0=None 1=Sub 2=Up 3=Average 4=Paeth,逐字节还原(PNG 规范 §9.2)
        for x in range(stride):
            a = line[x - ch] if x >= ch else 0
            b = prev[x]
            c = prev[x - ch] if x >= ch else 0
            if f == 1:
                line[x] = (line[x] + a) & 255
            elif f == 2:
                line[x] = (line[x] + b) & 255
            elif f == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                line[x] = (line[x] + (a if (pa <= pb and pa <= pc) else (b if pb <= pc else c))) & 255
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return w, h, ch, bytes(out)


def main():
    path = sys.argv[1]
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 20
    rows = int(sys.argv[3]) if len(sys.argv) > 3 else 40
    w, h, ch, px = load(path)
    print(f'{path}  {w}x{h}  ch={ch}')
    grid = []
    for ry in range(rows):
        row = []
        for rx in range(cols):
            x0, x1 = rx * w // cols, (rx + 1) * w // cols
            y0, y1 = ry * h // rows, (ry + 1) * h // rows
            s = n = 0
            # 每格抽 ~6×6 个点,不是全扫 —— 2600 行的截图全扫要十几秒,而结论一样
            for y in range(y0, y1, max(1, (y1 - y0) // 6)):
                for x in range(x0, x1, max(1, (x1 - x0) // 6)):
                    o = (y * w + x) * ch
                    s += (px[o] * 299 + px[o + 1] * 587 + px[o + 2] * 114) // 1000
                    n += 1
            row.append(s // max(1, n))
        grid.append(row)
    for row in grid:
        print('|' + ''.join(RAMP[min(9, v * 10 // 256)] for v in row) + '|')
    flat = [v for r in grid for v in r]
    print('亮度 min/max/avg =', min(flat), max(flat), sum(flat) // len(flat))
    print('不同亮度档位数 =', len(set(v // 16 for v in flat)), '(1 档 ⇒ 整屏一个颜色 = 白屏/纯色)')


if __name__ == '__main__':
    main()
