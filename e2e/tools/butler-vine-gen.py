# -*- coding: utf-8 -*-
"""生成「自然一些」的藤蔓顶篷 SVG(三档密度)。

为什么要生成而不是手写坐标:让藤看着像活的,靠的是**不规则**——
茎要从粗到细收成尖(SVG 的 stroke 做不到锥度,所以茎必须画成填充的闭合路径)、
叶子大小角度都要抖、左右两侧不对称、几股藤互相交叠。这些手写必然写成"很整齐的不规则",
用带固定种子的随机数反而更自然,而且改一个参数就能重排。
"""
import math, random

def bez(p0, c1, c2, p3, t):
    u = 1 - t
    return (u*u*u*p0[0] + 3*u*u*t*c1[0] + 3*u*t*t*c2[0] + t*t*t*p3[0],
            u*u*u*p0[1] + 3*u*u*t*c1[1] + 3*u*t*t*c2[1] + t*t*t*p3[1])

def dbez(p0, c1, c2, p3, t):
    u = 1 - t
    return (3*u*u*(c1[0]-p0[0]) + 6*u*t*(c2[0]-c1[0]) + 3*t*t*(p3[0]-c2[0]),
            3*u*u*(c1[1]-p0[1]) + 6*u*t*(c2[1]-c1[1]) + 3*t*t*(p3[1]-c2[1]))

def sample(segs, per=13):
    """把若干首尾相接的三次贝塞尔采成 [(点, 切线)],最后一段多采一个点收尾。"""
    out = []
    for i, sg in enumerate(segs):
        last = 1 if i == len(segs) - 1 else 0
        for k in range(per + last):
            t = k / per
            out.append((bez(*sg, t), dbez(*sg, t)))
    return out

def taper(segs, w0, w1, per=13):
    """锥形茎:沿中心线两侧按逐渐收细的半宽偏移,闭合成一条填充路径。
    宽度用 (1-u)**0.75 收 —— 线性收会让茎看着像个楔子,这个指数让它"粗一段再抽尖"。"""
    pts = sample(segs, per)
    n = len(pts) - 1
    L, R = [], []
    for i, (pt, tg) in enumerate(pts):
        u = i / n
        w = (w1 + (w0 - w1) * (1 - u) ** 0.75) / 2
        m = math.hypot(*tg) or 1.0
        nx, ny = -tg[1] / m, tg[0] / m
        L.append((pt[0] + nx*w, pt[1] + ny*w))
        R.append((pt[0] - nx*w, pt[1] - ny*w))
    d = 'M' + ' '.join(f'{x:.1f},{y:.1f}' for x, y in L)
    d += ' ' + ' '.join(f'{x:.1f},{y:.1f}' for x, y in reversed(R)) + 'Z'
    return d

def leaves(segs, rng, count, t0=0.12, t1=0.98, scale=(0.8, 1.5), droop=0.62, per=13, falloff=0.45):
    """沿茎撒叶子。角度 = 茎的法线方向与「正下方」按 droop 混合 ——
    纯法线会让垂下那段的叶子横着长,纯朝下又会贴着茎;混起来才既跟着茎又被重力拽着。"""
    pts = sample(segs, per)
    n = len(pts) - 1
    out = []
    for i in range(count):
        u = t0 + (t1 - t0) * (i + rng.uniform(-0.32, 0.32)) / max(count - 1, 1)
        u = min(max(u, 0.04), 0.99)
        pt, tg = pts[int(u * n)]
        side = 1 if i % 2 == 0 else -1
        tang = math.degrees(math.atan2(tg[1], tg[0]))
        normal = tang + 90 * side
        ang = normal * (1 - droop) + 90 * droop + rng.uniform(-16, 16)
        # 越往梢头叶子越小(falloff):像真藤,也把重量往根部/悬挂点那侧拉回来
        sc = rng.uniform(*scale) * (1 - falloff * u)
        out.append((pt[0], pt[1], ang, sc, rng.randrange(3), rng.random() < 0.5))
    return out

def curl(x, y, s=1.0, flip=False):
    """末端卷须:一小段锥形螺旋。"""
    f = -1 if flip else 1
    segs = [((x, y), (x + 7*s*f, y + 4*s), (x + 8*s*f, y + 12*s), (x + 1*s*f, y + 12.5*s)),
            ((x + 1*s*f, y + 12.5*s), (x - 4*s*f, y + 12.8*s), (x - 4.5*s*f, y + 7.5*s), (x + 1.5*s*f, y + 8*s))]
    return taper(segs, 1.9*s, 0.5*s, per=10)

# ── 三档密度:疏 / 中 / 满。左右刻意不对称(左边垂得长、右边短且位置不同)────────
J = (301, 16.5)   # 汇合点:立柱从按钮下来落在顶边上的这一点(= 1147 − 846)

def compose(level, seed):
    rng = random.Random(seed)
    stems, lv, blooms, curls = [], [], [], []

    def add(segs, w0, w1, nleaf, **kw):
        stems.append(taper(segs, w0, w1))
        lv.extend(leaves(segs, rng, nleaf, **kw))

    # 主藤向左:走得远(汇合点到左缘有 301px),但**刻意画细**、叶子也少 ——
    # 悬挂点在 72% 处偏右,左边再堆重量,卡片看着就会往左歪。
    A = [(J, (258, 9), (212, 25), (166, 15)),
         ((166, 15), (120, 5), (74, 27), (-6, 16))]
    # ⚠️ 向左/向右两股的**基宽必须一致**:它们在汇合点首尾相接,基宽不同,主藤的粗细就在那一点跳台阶
    add(A, 4.8, 0.8, {'V1': 6, 'V2': 8, 'V3': 10}[level], droop=0.7, scale=(0.75, 1.3))
    # 主藤向右:只有 119px 可走,所以画得更粗、叶子更密 —— 重量压在悬挂点这一侧
    B = [(J, (336, 26), (368, 8), (404, 19)),
         ((404, 19), (416, 24), (424, 15), (430, 22))]
    add(B, 4.8, 1.0, {'V1': 13, 'V2': 16, 'V3': 19}[level], droop=0.7, scale=(1.0, 1.75), falloff=0.2)

    if level in ('V2', 'V3'):
        # 第二股:从左边那根中途岔出来,斜着往右下方铺
        C = [((214, 21), (252, 34), (298, 25), (348, 33)),
             ((348, 33), (386, 40), (408, 29), (426, 34))]
        add(C, 3.0, 0.7, {'V2': 11, 'V3': 14}[level], droop=0.55)
    if level == 'V3':
        # 第三股:补左半边的空,连同小花把顶部彻底铺满
        D = [((104, 20), (146, 33), (192, 24), (236, 34)),
             ((236, 34), (268, 41), (288, 33), (306, 38))]
        add(D, 2.6, 0.6, 13, droop=0.5)
        E = [((60, 19), (92, 30), (128, 26), (158, 36))]
        add(E, 2.0, 0.5, 8, droop=0.5)
        for x, y in [(126, 30), (238, 27), (334, 26), (76, 25), (392, 31)]:
            blooms.append((x + rng.uniform(-4, 4), y + rng.uniform(-3, 3), rng.uniform(0.85, 1.25)))

    # ── 两侧垂下:**右长左短** ─────────────────────────────────────────────
    # 悬挂点在 x=301(整宽 420 的 72%)—— 偏右。把它当成真的吊起来算力矩:
    # 左半边有 301px 宽、右半边只有 119px,卡片本身就往左偏得厉害。
    # 所以藤的重量要压在**右侧**才配平;左边只留一小截交代一下。
    dl_len = {'V1': 60, 'V2': 92, 'V3': 108}[level]
    DL = [((10, 18), (-4, 38), (15, 56), (2, 78))]
    if level != 'V1':
        DL.append(((2, 78), (-7, 94), (9, 106), (1, dl_len + 6)))
    add(DL, 2.3, 0.55, {'V1': 3, 'V2': 6, 'V3': 7}[level], droop=0.42, scale=(0.75, 1.25))
    curls.append(curl(1, dl_len + 4, 0.8))

    dr_len = {'V1': 142, 'V2': 196, 'V3': 222}[level]
    DR = [((412, 20), (430, 42), (410, 62), (421, 88)),
          ((421, 88), (432, 112), (412, 130), (422, 156)),
          ((422, 156), (431, 176), (415, 190), (423, dr_len + 8))]
    if level == 'V1':
        DR = DR[:2] + [((422, 156), (429, 168), (417, 176), (423, dr_len + 6))]
    add(DR, 3.8, 0.85, {'V1': 13, 'V2': 20, 'V3': 26}[level], droop=0.42, scale=(1.05, 1.85), falloff=0.25)
    curls.append(curl(423, dr_len + 6, 1.05, flip=True))

    if level != 'V1':
        # 右半边再加一股:只在**让出来的那条带里**打转,再往下就会压住「去看看」那排按钮
        DR2 = [((356, 24), (347, 38), (361, 48), (352, 60))]
        add(DR2, 2.4, 0.6, {'V2': 7, 'V3': 10}[level], droop=0.45, scale=(0.95, 1.45), falloff=0.25)
        curls.append(curl(352, 58, 0.7))

    if level == 'V3':
        # 再挂一小股短的(位置刻意不在两端),纯为了打破左右呼应
        DM = [((268, 19), (261, 33), (275, 43), (267, 56))]
        add(DM, 1.9, 0.5, 5, droop=0.45, scale=(0.8, 1.25))
        curls.append(curl(267, 54, 0.62))

    body = []
    for d in stems:
        body.append(f'<path class="vn__stem" d="{d}"/>')
    for d in curls:
        body.append(f'<path class="vn__stem" d="{d}"/>')
    for x, y, a, sc, shp, alt in lv:
        c = 'vn__leaf vn__leaf--alt' if alt else 'vn__leaf'
        body.append(f'<use href="#lf{shp+1}" class="{c}" '
                    f'transform="translate({x:.1f} {y:.1f}) rotate({a:.0f}) scale({sc:.2f})"/>')
    for x, y, sc in blooms:
        body.append(f'<g class="vn__bloom" transform="translate({x:.1f} {y:.1f}) scale({sc:.2f})">'
                    f'<circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/>'
                    f'<circle cx="-2.8" cy="1.5" r="1.4"/></g>')
    return (f'<svg class="canopy canopy--{level}" viewBox="0 0 420 230" aria-hidden="true">'
            + ''.join(body) + '</svg>'), len(lv), len(stems), len(blooms)

for lvl, seed in [('V1', 11), ('V2', 23), ('V3', 41)]:
    svg, nl, ns, nb = compose(lvl, seed)
    open(f'canopy-{lvl}.svg.txt', 'w').write(svg)
    print(f'{lvl}: {ns} 根茎, {nl} 片叶, {nb} 朵花, {len(svg)/1024:.1f} KB')
