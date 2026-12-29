#!/usr/bin/env python3
"""把锁屏页 / 离线页那两款字体裁成只剩用到的字,写进 src/fonts/。改了 src/scene-text.ts 的文案就重跑一遍。

两款都是 OFL 1.1(授权原文在 licenses/),都没有声明 Reserved Font Name,裁完可以原名分发:
  站酷快乐体   https://github.com/google/fonts/tree/main/ofl/zcoolkuaile      ZCOOLKuaiLe-Regular.ttf
  霞鹜漫黑     https://github.com/lxgw/LxgwMarkerGothic/releases             LXGWMarkerGothic-Regular.ttf

用法(仓库根;fonttools 不进仓库依赖,临时 venv 装):
    python3 -m venv .selena-out/fontvenv && .selena-out/fontvenv/bin/pip install fonttools
    .selena-out/fontvenv/bin/python plugins/public/kindle/tools/subset-fonts.py <放那两个 ttf 的目录>
"""
import os
import re
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
text = open(os.path.join(PLUGIN, 'src/scene-text.ts'), encoding='utf8').read()
# 引号里的都算,多带几个英文字母无所谓
chars = set(''.join(re.findall(r"'([^']*)'", text)))

for name in ('ZCOOLKuaiLe-Regular.ttf', 'LXGWMarkerGothic-Regular.ttf'):
    font = TTFont(os.path.join(sys.argv[1], name))
    opts = subset.Options()
    opts.layout_features = []
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    opts.notdef_outline = True
    opts.hinting = False
    sub = subset.Subsetter(opts)
    sub.populate(text=''.join(sorted(chars)))
    sub.subset(font)
    out = os.path.join(PLUGIN, 'src/fonts', name.replace('-Regular', '-subset'))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    font.save(out)
    cmap = font.getBestCmap()
    miss = ''.join(sorted(c for c in chars if ord(c) not in cmap))
    n = font['name']
    print(f'{out}: {os.path.getsize(out) / 1024:.0f}KB,{len(chars)} 字,缺 {miss or "无"};{n.getDebugName(1)} / {n.getDebugName(13)}')
