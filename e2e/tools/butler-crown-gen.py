# -*- coding: utf-8 -*-
# 生成秘书面板吊挂装饰里「绕头像那一株」(设置→秘书→吊挂装饰,青藤铺满)。
#
# 产物是 src/renderer/src/butler-hanger.tsx 里 bhang__crown / bhang__link 那两段死路径。
# 那两段**不要手改** —— 要调走位/密度/贴多近就改这里再整段替换。
# 顶篷(沿面板顶边铺开那一片)是另一个脚本:e2e/tools/butler-vine-gen.py。
#
# 跑法:python3 e2e/tools/butler-crown-gen.py  → e2e/shots/crown-<preset>-{crown,link}.svg.txt
#      三个 preset 都会出,拿去 e2e/tools/butler-crown-preview.mjs 在真机里比。
#      落地的是 SHIPPED 那一个。
"""藤蔓绕的是**头像**,不是按钮盒。

2026-08-06 秘书按钮幽灵化了(背景块和边框全撤,只剩一张 18px 的脸,见 styles.css
「标题栏那颗秘书」)。在那之前这一株是贴着 30×26 的**按钮圆角矩形**外扩 4.2 画的,
于是幽灵化之后主茎离真正看得见的头像边缘有 8~10px —— 读成「绕着一团空气转」。
同时旧的弧只有 112°→252° 共 140°、而且全在左半边,那根本不是「绕」,
是「在她左边竖着长了一根」。

现在:贴 **18px 头像的圆**(半径 9)走,弧从下巴(≈6 点)兜过去、沿左脸爬到头顶
(≈11 点收手),再分一小股短弧撑住右下(5 点 → 3 点半)。12 点到 3 点让给角标。

⚠️ 定稿参数:FOOT_DX = 0.0(茎脚落在 x=28,正对头像中心下方)。
   改 FOOT_DX 之后,butler-vine-gen.py 里顶篷的汇合点 J 必须右移同样的距离,
   否则两株藤在面板顶边上接不起来。
"""
import math, os, random

HERE = os.path.dirname(os.path.abspath(__file__))
exec(open(os.path.join(HERE, 'butler-vine-gen.py')).read().split('# ── 三档密度')[0])

# 画布 56×54;**y=35 就是按钮底边**(见 styles.css 的 `top: calc(var(--bh-top) - 35px)`),
# 于是 y=51.5 落在面板顶边上(35 + 16.5 的缝),茎脚就在那儿。
CX, CY = 28.0, 22.0                     # 头像中心 = 按钮中心
FACE_R = 9.0                            # 头像 18×18 ⇒ 半径 9
PANEL_Y = 51.5
FOOT_DX = 0.0

# 她正在办事时头像会**呼吸**:`transform: scale(1.1)`(styles.css 的 butler-btn-breathe)
# ⇒ 峰值半径 9 × 1.1 = 9.9。主茎的**内缘**必须一直待在这个数外面,否则呼吸到顶那一帧
# 茎会贴上脸(读成粘住了/穿模)。留 0.7px 余量,自检见 build() 末尾。
BREATHE_R = FACE_R * 1.1
CLEAR = 0.7

# 角标不在按钮里 —— 它是 15×15、挂在按钮右上角**外面**。
# ⚠️ 这个位置**变过**:老代码按 top:-5/right:-5 算成 (33,4,48,19);
#    styles.css `.titlebar__badge-dot` 现在是 -2/-2 ⇒ 按钮盒 x13..43 / y9..35 折算成 (30,7,45,22)。
#    它正压在头像的右上角上,所以 12 点到 3 点那一段主茎、叶子、小叉都得让开。
BADGE = (30.0, 7.0, 45.0, 22.0)


def in_badge(x, y, pad=1.5):
    l, t, r, b = BADGE
    return (l - pad) <= x <= (r + pad) and (t - pad) <= y <= (b + pad)


def on_face(x, y, d=0.0):
    """点在不在「头像向外扩 d」的那个圆里。"""
    return math.hypot(x - CX, y - CY) <= FACE_R + d


def boundary(theta, d):
    """从头像中心沿 theta 射出去、落在「外扩 d」那条圆周上 —— 于是能用「几点钟」描述位置。"""
    r = FACE_R + d
    return (CX + r * math.cos(theta), CY + r * math.sin(theta))


def hug(a0, a1, d_at, n=88, wob=1.0, phase=0.0):
    """沿头像外侧从 a0 走到 a1(角度,度)。

    离边距离由 d_at(u) 给(而不是一个常数)—— 「缠绕」那版要靠它在某一段主动扎进脸里;
    再叠一点正弦抖动,免得描成一条机器圆。"""
    pts = []
    for i in range(n + 1):
        u = i / n
        th = math.radians(a0 + (a1 - a0) * u)
        pts.append(boundary(th, d_at(u) + wob * math.sin(u * math.pi * 2.6 + phase)))
    return pts


def taper_poly(pts, w0, w1, flare=0.0, flare_span=0.16):
    """锥形茎。flare:根部额外的喇叭口 —— 细茎直接顶在粗主藤上会读成一个硬 T 字接头,
    根部先胀开到和主藤同宽再收细,才像从主藤上分出来的。"""
    n = len(pts) - 1
    L, R = [], []
    for i, (x, y) in enumerate(pts):
        px, py = pts[max(i - 1, 0)]
        nx2, ny2 = pts[min(i + 1, n)]
        tx, ty = nx2 - px, ny2 - py
        m = math.hypot(tx, ty) or 1.0
        u = i / n
        w = (w1 + (w0 - w1) * (1 - u) ** 0.75) / 2
        if flare and u < flare_span:
            w += flare * (1 - u / flare_span) ** 2 / 2
        ox, oy = -ty / m * w, tx / m * w
        L.append((x + ox, y + oy)); R.append((x - ox, y - oy))
    return ('M' + ' '.join(f'{x:.1f},{y:.1f}' for x, y in L) + ' '
            + ' '.join(f'{x:.1f},{y:.1f}' for x, y in reversed(R)) + 'Z')


def half_widths(pts, w0, w1):
    """taper_poly 会给每个点用多宽 —— 自检「内缘离脸多近」要用它,不能拿中心线糊弄过去。"""
    n = len(pts) - 1
    return [(w1 + (w0 - w1) * (1 - i / n) ** 0.75) / 2 for i in range(len(pts))]


def shoot(pts, u, length, lean, rng, out, leaf_scale=(0.62, 0.95)):
    """从主茎第 u 处分一根小叉,朝**外**支棱出去(带一点侧偏),末端挂一两片叶。"""
    i = max(1, min(len(pts) - 2, int(u * (len(pts) - 1))))
    (x, y) = pts[i]
    px, py = pts[i - 1]
    tx, ty = pts[i + 1][0] - px, pts[i + 1][1] - py
    m = math.hypot(tx, ty) or 1
    ox, oy = x - CX, y - CY                       # 外法线 = 从头像中心指向该点
    om = math.hypot(ox, oy) or 1
    ox, oy = ox / om, oy / om
    a = math.radians(lean)
    dx = ox * math.cos(a) - oy * math.sin(a)
    dy = ox * math.sin(a) + oy * math.cos(a)
    tip = (x + dx * length, y + dy * length)
    mid = (x + dx * length * 0.55 - ty / m * length * 0.22, y + dy * length * 0.55 + tx / m * length * 0.22)
    seg = [(x, y), mid, tip]
    dense = []
    for k in range(9):
        t = k / 8
        bx = (1 - t) ** 2 * seg[0][0] + 2 * (1 - t) * t * seg[1][0] + t * t * seg[2][0]
        by = (1 - t) ** 2 * seg[0][1] + 2 * (1 - t) * t * seg[1][1] + t * t * seg[2][1]
        dense.append((bx, by))
    out['stems'].append(taper_poly(dense, 1.5, 0.45))
    for k in (5, 8):
        lx, ly = dense[min(k, 8)]
        ang = math.degrees(math.atan2(dy, dx)) * 0.5 + 90 * 0.5 + rng.uniform(-18, 18)
        if in_badge(lx, ly) or on_face(lx, ly, -0.5):
            continue
        out['lv'].append((lx, ly, ang, rng.uniform(*leaf_scale), rng.randrange(3), rng.random() < 0.5))
    return tip


def smooth_rise(base, main, lean=30.0, pull=10.0, out=9.0, n=30):
    """从面板那头斜着搭到 main 起点的一段,**并且出口切线和 main 起点的切线对齐**。

    ⚠️ 这是「接缝上那个折角」的解法。原先立柱和主茎是两条独立的锥形路径,在接点上不但
    宽度差半个像素,切线方向也不一样 —— 于是接缝处露出一个硬角。现在让立柱的最后一个
    控制点沿主茎起点切线**反向退 pull**,两段就相切;再把两段的点接成一条折线交给
    taper_poly 一次成型,宽度也就连续了。
    """
    p3 = main[0]
    tx, ty = main[1][0] - p3[0], main[1][1] - p3[1]
    m = math.hypot(tx, ty) or 1.0
    c2 = (p3[0] - tx / m * pull, p3[1] - ty / m * pull)
    a = math.radians(lean)   # 起手切线显式给:正数往左倾。让曲线自己找方向会退回近垂直。
    c1 = (base[0] - math.sin(a) * out, base[1] - math.cos(a) * out)
    return [bez(base, c1, c2, p3, i / n) for i in range(n + 1)]


def smooth(pts, passes=6):
    """三点移动平均。采样在曲率变化处导数不连续,会留下细小折点;走几遍就足以抹平,
    而整体走位一点不动(端点固定不参与)。"""
    for _ in range(passes):
        out = [pts[0]]
        for i in range(1, len(pts) - 1):
            out.append(((pts[i - 1][0] + 2 * pts[i][0] + pts[i + 1][0]) / 4,
                        (pts[i - 1][1] + 2 * pts[i][1] + pts[i + 1][1]) / 4))
        out.append(pts[-1])
        pts = out
    return pts


def turn_max(pts, lo, hi):
    """折线在 [lo,hi] 这段里的最大转角(度)—— 把「平不平滑」量出来,而不是靠眼看。"""
    worst = 0.0
    for i in range(max(lo, 1), min(hi, len(pts) - 2)):
        ax, ay = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
        bx, by = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
        na, nb = math.hypot(ax, ay), math.hypot(bx, by)
        if na < 1e-6 or nb < 1e-6:
            continue
        c = max(-1.0, min(1.0, (ax * bx + ay * by) / (na * nb)))
        worst = max(worst, math.degrees(math.acos(c)))
    return worst


def split_at_y(full, y_cut=40.0):
    """在 y=y_cut 处把整条折线切成 (link 段, crown 段)。

    ⚠️ **不能**切在「立柱和主茎的接点」上(旧版就是这么切的)。贴着圆走以后主茎最低点只到
       y≈33,接点跟着跑到 40 以上 —— 而 .bhang__link 那层是钉在 y=40(按钮底下方 5px)做
       scaleY 的,切点在锚点上方,拉伸时接缝会自己张开。切在 y≈40 才和那层对得上。
    整条折线是**从面板那头(y=51.5)往上走**的,所以取**第一个**升到 y_cut 以上的点。
    """
    for i, (_, y) in enumerate(full):
        if y <= y_cut:
            return i
    return len(full) // 2


def arc_leaves(pts, count, rng, out, scale):
    """沿一段弧撒叶子:一律朝**外**(法线)再往下垂一点。"""
    for j in range(count):
        i = int((j + 0.5) / count * (len(pts) - 1))
        x, y = pts[i]
        if in_badge(x, y):
            continue
        ang = math.degrees(math.atan2(y - CY, x - CX)) * 0.45 + 90 * 0.55 + rng.uniform(-16, 16)
        out['lv'].append((x, y, ang, rng.uniform(*scale), rng.randrange(3), rng.random() < 0.5))


def build(key):
    cfg = PRESETS[key]
    rng = random.Random(cfg['seed'])
    out = {'stems': [], 'lv': [], 'link': None, 'seam_leaf': None}
    leaf = cfg['leaf']

    main = hug(cfg['a0'], cfg['a1'], cfg['d_at'], wob=cfg['wob'], phase=cfg['phase'])
    rise_pts = smooth_rise((28 + FOOT_DX, PANEL_Y), main, lean=cfg['lean'], out=8.0, pull=5.0)
    # 立柱和主茎先接成**一条**连续折线并一次平滑 —— 接缝处既不折角也不跳宽度。
    full = smooth(rise_pts + main[1:], passes=6)
    joint = split_at_y(full)
    # 然后在切点上分成两段输出:
    #   link  跨过缝隙那一段 → 要跟着面板做拉伸/摆动(不然掉落时藤会断开)
    #   crown 绕头像那一圈   → 抓在按钮上,一动不动
    # 切点两侧共用同一个宽度 w_split,所以接缝仍然连续。
    u_split = joint / (len(full) - 1)
    w_split = 0.7 + (2.95 - 0.7) * (1 - u_split) ** 0.75
    out['link'] = taper_poly(full[:joint + 1], 2.95, w_split, flare=1.9)  # 2.95+1.9≈4.85,接主藤的 4.8
    crown_line = full[joint:]
    out['stems'].append(taper_poly(crown_line, w_split, 0.7))

    # ── 接缝上盖一片叶子 ────────────────────────────────────────────────────
    # 两段是分别做动画的(下段拉伸、上段钉死),接缝再怎么算都会在动的过程中露出一点台阶感。
    # 省事又自然的办法:拿一片叶子压住它。关键在于**这一点是不动的** —— 下段以自己的上端
    # (即接缝)为原点做 scaleY,所以叶子放在**钉死的那一段(crown)里**就能一直盖住。
    jx, jy = full[joint]
    px, py = full[max(joint - 3, 0)]
    la = math.degrees(math.atan2(jy - py, jx - px)) + 72   # 横着压过接缝(和茎成 ~72°)
    out['seam_leaf'] = (jx - math.cos(math.radians(la)) * 2.6,
                        jy - math.sin(math.radians(la)) * 2.6, la, 1.18)

    # ── 右下那一小股 ─────────────────────────────────────────────────────────
    # 主茎从下巴兜过去只管左半边;右上被角标占死,右**下**若空着整株会读成「歪在左边」。
    side = None
    if cfg.get('side'):
        b0, b1, bw = cfg['side']
        side = hug(b0, b1, cfg.get('d_side', cfg['d_at']), n=44,
                   wob=cfg['wob'] * 0.8, phase=cfg['phase'] + 1.4)
        out['stems'].append(taper_poly(side, bw, 0.55))
        arc_leaves(side, cfg['side_leaves'], rng, out, (leaf[0] * 0.85, leaf[1] * 0.85))
        out['stems'].append(curl(*side[-1], 0.42))

    # ── 叶子 ────────────────────────────────────────────────────────────────
    # ⚠️ 叶子尺寸必须跟着「贴多近」一起收:一片叶子长 ~7px,而整张脸只有 18px。贴到 outline
    #    那一圈还用外圈那档大小(0.7~1.1),叶子会把她整个吞掉(2026-08-06 实拍到过)。
    arc_leaves(main, cfg['leaves'], rng, out, leaf)
    # 往**里**搭的那几片:锚点直接放在头像边缘上(r = FACE_R + inset,inset 为负 = 压到脸上),
    # 这是「攀爬」而不是「在旁边长着」的读感来源。
    for th_deg, inset, sc in cfg.get('onto', []):
        x, y = boundary(math.radians(th_deg), inset)
        if in_badge(x, y):
            continue
        out['lv'].append((x, y, th_deg * 0.45 + 90 * 0.55 + rng.uniform(-10, 10),
                          sc, rng.randrange(3), rng.random() < 0.5))
    for u, ln, lean in cfg['shoots']:
        shoot(main, u, ln, lean, rng, out, leaf_scale=(leaf[0] * 0.9, leaf[1] * 0.9))
    out['stems'].append(curl(*main[-1], cfg['curl']))

    # ⚠️ 产物是**贴进 TSX 的**,所以属性一律 `className`(写 `class` React 会整条丢掉,
    #    藤照样画得出来但一个类都不生效 ⇒ 变成默认黑色填充)。
    #    e2e/tools/butler-crown-preview.mjs 注进真 DOM 前会自己换回 `class`。
    body = [f'<path className="bh-stem" d="{d}"/>' for d in out['stems']]
    for x, y, a, sc, shp, alt in out['lv']:
        c = 'bh-leaf bh-leaf--alt' if alt else 'bh-leaf'
        body.append(f'<use href="#bh-lf{shp+1}" className="{c}" '
                    f'transform="translate({x:.1f} {y:.1f}) rotate({a:.0f}) scale({sc:.2f})"/>')
    lx, ly, la, lsc = out['seam_leaf']
    # 压在最后 = 画在所有茎之上,才能真的盖住接缝
    body.append(f'<use href="#bh-lf2" className="bh-leaf bh-leaf--seam" '
                f'transform="translate({lx:.1f} {ly:.1f}) rotate({la:.0f}) scale({lsc:.2f})"/>')

    # ── 自检:量出来,不靠眼看 ────────────────────────────────────────────────
    # ① 呼吸净空:主茎**内缘**(中心线减去该点的半宽)离头像呼吸峰值还有多少。
    #    这一条是 2026-08-07 加的 —— 「贴得更近」和「她还要胀 10% 地呼吸」是会打架的两件事。
    hw = half_widths(crown_line, w_split, 0.7)
    inner = [math.hypot(x - CX, y - CY) - w for (x, y), w in zip(crown_line, hw)]
    if side:
        shw = half_widths(side, cfg['side'][2], 0.55)
        inner += [math.hypot(x - CX, y - CY) - w for (x, y), w in zip(side, shw)]
    tight = min(inner)
    ok = '✓' if tight >= BREATHE_R + CLEAR else ('—' if cfg.get('crosses_face') else '✗')
    rr = [math.hypot(x - CX, y - CY) for x, y in main]
    badge_hit = sum(1 for x, y in main + (side or []) if in_badge(x, y, 0))
    leaf_badge = sum(1 for x, y, *_ in out['lv'] if in_badge(x, y, 0))
    onto_n = sum(1 for x, y, *_ in out['lv'] if on_face(x, y, 0))
    print(f'{key:>5}{"  ← 落地" if key == SHIPPED else "        "}: '
          f'主茎半径 {min(rr):.1f}~{max(rr):.1f}(头像 {FACE_R:.0f})  '
          f'{ok} 茎内缘最近 {tight:.2f}(呼吸峰值 {BREATHE_R:.1f} + 余量 {CLEAR})  '
          f'叶子搭到脸上 {onto_n} 片  压角标 茎{badge_hit}/叶{leaf_badge}  '
          f'切点 y={full[joint][1]:.1f} 宽 {w_split:.2f}  接缝转角 {turn_max(full, joint - 3, joint + 3):.1f}°')

    crown = f'<svg className="bhang__crown" viewBox="0 0 56 54">{"".join(body)}</svg>'
    link = (f'<svg className="bhang__link" viewBox="6 40 44 11.5" preserveAspectRatio="none">'
            f'<path className="bh-stem" d="{out["link"]}"/></svg>')
    OUT = os.path.join(HERE, 'shots')
    os.makedirs(OUT, exist_ok=True)
    open(os.path.join(OUT, f'crown-{key}-crown.svg.txt'), 'w').write(crown)
    open(os.path.join(OUT, f'crown-{key}-link.svg.txt'), 'w').write(link)
    return crown, link


# ── 三版走位 ────────────────────────────────────────────────────────────────
# 共同的形:主茎从**下巴**(≈6 点)兜过去、沿**左脸**爬到**头顶**(≈11 点收手),
# 再从起手附近分一小股短弧撑住**右下**(5 点 → 3 点半,收在角标下方)。
# 唯一的禁区是角标:15×15 挂在按钮右上角外 ⇒ 占住 12 点到 3 点。
# 2026-08-06 三版都在真机上拍过(e2e/tools/butler-crown-preview.mjs),用户选了 hug。
PRESETS = {
    # ① 贴圈:整株仍在头像那圈 outline 外面(离脸 4.4px),一片脸都不碰。最保守。
    'ring': dict(seed=7, a0=104, a1=268, wob=1.0, phase=0.6, lean=32.0,
                 d_at=lambda u: 5.4, leaves=10, leaf=(0.7, 1.1), curl=0.55,
                 side=(88, 18, 2.0), side_leaves=4,
                 shoots=[(0.2, 7.0, -32), (0.55, 8.0, 18), (0.85, 6.0, -24)]),
    # ② 抱头(**落地的这版**):主茎贴到头像边上,几片小叶直接搭在她的轮廓上。
    #    ⚠️ d_at 这个数被两头夹着,别随手改:
    #       下限 —— 呼吸峰值 9.9 + 余量 0.7 = 10.6,茎的**内缘**不能比它更近(上面自检卡的就是它);
    #       上限 —— 再远就退回「① 贴圈」,没有「搭在她身上」的读感了。
    'hug': dict(seed=13, a0=102, a1=270, wob=0.9, phase=0.6, lean=30.0,
                d_at=lambda u: 3.5, leaves=8, leaf=(0.48, 0.74), curl=0.42,
                side=(88, 18, 1.8), side_leaves=3,
                onto=[(132, -1.4, 0.52), (176, -1.8, 0.58), (222, -1.4, 0.52)],
                shoots=[(0.3, 5.0, -28), (0.72, 5.5, 20)]),
    # ③ 缠绕:②的基础上,主茎在 9 点那一段**真的横过左脸**。最像「缠上去」,
    #    但它和呼吸是冲突的(茎本来就在脸里,自检那条对它不适用),而且换成上传的人像照片时
    #    会盖住半张脸 —— 2026-08-06 被否。
    'wrap': dict(seed=21, a0=102, a1=270, wob=0.8, phase=1.2, lean=30.0,
                 d_at=lambda u: 2.9 + (-6.4) * math.exp(-((u - 0.42) / 0.14) ** 2),
                 d_side=lambda u: 2.9, crosses_face=True,
                 leaves=8, leaf=(0.48, 0.74), curl=0.42,
                 side=(88, 18, 1.8), side_leaves=3,
                 onto=[(124, -1.2, 0.50), (238, -1.4, 0.54)],
                 shoots=[(0.16, 5.0, -30), (0.8, 5.5, 20)]),
}
SHIPPED = 'hug'

if __name__ == '__main__':
    for k in PRESETS:
        build(k)
