#!/usr/bin/env python3
"""手账皮中文手写体:小赖字体(Xiaolai SC,OFL 1.1)→ GB2312 全集子集 woff2。

产物:本插件的 src/fonts/xiaolai-gb2312.woff2(授权原文在 licenses/OFL-xiaolai.txt)。

为什么是 GB2312 全部 6763 字(~1.4MB)而不是"只裁用到的那几十个字":这支字体喂的是题注 /
问候 / 秘书副标三处**文案**,文案会改;缺字形的表现是那几个字静默回落苹方,同一行两种字形、
不报错。

构建时 scripts/skin-build.mjs 把 src/shouzhang.css 里的 url('./fonts/…') 烤成 data URI。

上游:https://github.com/lxgw/kose-font/releases(Xiaolai-Regular.ttf),OFL 未声明 Reserved
Font Name,子集化后可以原名分发;CSS 里仍用自己的 family 名 'Xiaolai Embed',不和系统里
可能装着的完整版撞名。

用法(fonttools + brotli 不进仓库依赖,临时 venv 装):
    python3 -m venv .selena-out/fontvenv && .selena-out/fontvenv/bin/pip install fonttools brotli
    curl -L -o .selena-out/fonts-dl/Xiaolai-Regular.ttf \\
      https://github.com/lxgw/kose-font/releases/download/v3.126/Xiaolai-Regular.ttf
    .selena-out/fontvenv/bin/python plugins/public/skin-shouzhang/tools/subset-font.py .selena-out/fonts-dl/Xiaolai-Regular.ttf
"""
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

SRC = sys.argv[1]
PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(PLUGIN, 'src/fonts/xiaolai-gb2312.woff2')

chars = set(chr(c) for c in range(0x20, 0x7F))  # ASCII 可打印(题注里的英文名字、问候里的半角标点)
chars |= set('，。、；：？！“”‘’（）《》【】〔〕—…·・「」『』～￥％＋－×÷°')
for hi in range(0xB0, 0xF8):  # GB2312 汉字区 16–87 区
    for lo in range(0xA1, 0xFF):
        try:
            chars.add(bytes([hi, lo]).decode('gb2312'))
        except UnicodeDecodeError:
            pass

font = TTFont(SRC)
opts = subset.Options()
opts.flavor = 'woff2'
opts.layout_features = ['kern', 'liga', 'locl', 'palt', 'vert']
opts.name_IDs = ['*']
opts.notdef_outline = True
opts.hinting = False  # 手写体在 10–15px 靠 Chromium 自己的抗锯齿,TT hinting 指令只占体积
sub = subset.Subsetter(opts)
sub.populate(text=''.join(sorted(chars)))
sub.subset(font)
font.flavor = 'woff2'
font.save(OUT)
cmap = font.getBestCmap()
miss = [c for c in chars if ord(c) not in cmap]
print(f'{OUT}: {os.path.getsize(OUT) / 1024:,.0f} KB, {len(chars)} 字请求, 缺 {len(miss)}: {"".join(sorted(miss))[:40]}')
