"""诊断:DevTools Performance trace 里 requestIdleCallback 为什么等这么久。

用法: python3 -I e2e/_trace-idle-starve.py <Trace-*.json[.gz]>

输出:
  1. 每个渲染进程主线程的 idle 回调等待分布(RequestIdleCallback → FireIdleCallback)
  2. 等得最久的几次:等待窗口里主线程的忙闲 —— 顶层任务数、忙的占比、最大空隙、
     每 100ms 一格的忙碌时间和出帧数、按子事件类别 / JS 来源汇总的耗时
"""
import gzip
import json
import sys
from collections import Counter, defaultdict

path = sys.argv[1]
op = gzip.open if path.endswith('.gz') else open
with op(path, 'rt', encoding='utf-8') as f:
    raw = json.load(f)
events = raw['traceEvents'] if isinstance(raw, dict) else raw
print(f'events={len(events)}')

# ── 线程名 / 进程名 ────────────────────────────────────────────────
tname, pname = {}, {}
for e in events:
    if e.get('ph') == 'M':
        if e.get('name') == 'thread_name':
            tname[(e['pid'], e['tid'])] = e['args'].get('name')
        elif e.get('name') == 'process_name':
            pname[e['pid']] = e['args'].get('name')
mains = {k for k, v in tname.items() if v == 'CrRendererMain'}

# 每个渲染进程的 URL(TracingStartedInBrowser 里的 frames)
urls = defaultdict(set)
for e in events:
    if e.get('name') == 'TracingStartedInBrowser':
        for fr in (e.get('args', {}).get('data', {}) or {}).get('frames', []) or []:
            if fr.get('processId'):
                urls[fr['processId']].add((fr.get('url') or '')[:80])
    elif e.get('name') in ('FrameCommittedInBrowser', 'CommitLoad'):
        d = e.get('args', {}).get('data', {}) or {}
        if d.get('processId') and d.get('url'):
            urls[d['processId']].add(d['url'][:80])

# ── idle 回调 ────────────────────────────────────────────────────────
req, fire = {}, {}
for e in events:
    n = e.get('name')
    if n == 'RequestIdleCallback':
        d = e.get('args', {}).get('data', {}) or {}
        req[(e['pid'], d.get('id'))] = (e['ts'], e['tid'], d.get('timeout'))
    elif n == 'FireIdleCallback':
        d = e.get('args', {}).get('data', {}) or {}
        fire[(e['pid'], d.get('id'))] = (e['ts'], e.get('dur', 0), d.get('allottedMilliseconds'), d.get('timedOut'))

waits = []
for k, (rts, tid, to) in req.items():
    if k in fire:
        fts, dur, allot, tout = fire[k]
        waits.append(dict(pid=k[0], tid=tid, id=k[1], req=rts, fire=fts, wait=(fts - rts) / 1000, run=dur / 1000, allot=allot, timedOut=tout, timeout=to))
unfired = [k for k in req if k not in fire]

print('\n== 渲染进程主线程 ==')
for (pid, tid) in sorted(mains):
    w = [x['wait'] for x in waits if x['pid'] == pid]
    w.sort()
    q = (lambda p: round(w[min(len(w) - 1, int(len(w) * p))], 1)) if w else (lambda p: None)
    print(f'pid={pid} tid={tid} urls={sorted(urls.get(pid, []))[:3]}')
    print(f'   idle 回调 {len(w)} 次  p50={q(.5)}ms p90={q(.9)}ms max={w[-1] if w else None}ms  >200ms 的 {sum(1 for x in w if x > 200)} 次  未触发 {sum(1 for k in unfired if k[0] == pid)}')

# ── 等最久的几次:窗口内主线程忙闲 ──────────────────────────────
by_thread = defaultdict(list)
for e in events:
    if e.get('ph') == 'X' and 'ts' in e:
        by_thread[(e['pid'], e['tid'])].append(e)
for v in by_thread.values():
    v.sort(key=lambda e: e['ts'])


def is_top(e):
    c = e.get('cat', '')
    return 'toplevel' in c.split(',') or e.get('name') in ('ThreadControllerImpl::RunTask', 'RunTask')


INTEREST = ('FunctionCall', 'TimerFire', 'FireAnimationFrame', 'EventDispatch', 'HandlePostMessage',
            'UpdateLayoutTree', 'Layout', 'PrePaint', 'Paint', 'Layerize', 'Commit', 'ParseHTML',
            'EvaluateScript', 'v8.compile', 'MinorGC', 'MajorGC', 'V8.GC_SCAVENGER', 'FireIdleCallback',
            'ResizeObserverController::BroadcastObservations', 'IntersectionObserverController::computeIntersections',
            'ScheduleStyleRecalculation', 'RunMicrotasks', 'V8.RunMicrotasks', 'XHRReadyStateChange',
            'v8.callFunction', 'v8.run', 'BeginMainThreadFrame', 'ProxyMain::BeginMainFrame', 'BeginFrame',
            'PaintImage', 'Decode Image', 'UpdateLayerTree', 'HitTest', 'MessagePort')


def summarize(w, label):
    pid, tid = w['pid'], w['tid']
    t0, t1 = w['req'], w['fire']
    evs = [e for e in by_thread[(pid, tid)] if e['ts'] < t1 and e['ts'] + e.get('dur', 0) > t0]
    tops = [e for e in evs if is_top(e)]
    # 顶层任务按时间合并成忙段
    busy = 0
    segs = []
    for e in tops:
        s, en = max(e['ts'], t0), min(e['ts'] + e.get('dur', 0), t1)
        if en > s:
            segs.append((s, en))
    segs.sort()
    merged = []
    for s, en in segs:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], en)
        else:
            merged.append([s, en])
    busy = sum(en - s for s, en in merged)
    gaps = []
    prev = t0
    for s, en in merged:
        gaps.append(s - prev)
        prev = en
    gaps.append(t1 - prev)
    span = (t1 - t0) or 1
    print(f'\n== {label}: pid={pid} id={w["id"]} 等 {w["wait"]:.1f}ms(执行 {w["run"]:.2f}ms, allotted={w["allot"]}, timedOut={w["timedOut"]}, timeout={w["timeout"]})')
    print(f'   顶层任务 {len(tops)} 个, 忙 {busy / 1000:.1f}ms = {busy * 100 / span:.0f}%, 最大空隙 {max(gaps) / 1000:.1f}ms, ≥5ms 的空隙 {sum(1 for g in gaps if g >= 5000)} 个')
    durs = sorted((e.get('dur', 0) / 1000 for e in tops), reverse=True)
    print(f'   顶层任务耗时 top10: {[round(d, 1) for d in durs[:10]]}')
    hist = Counter('<0.1' if d < .1 else '<1' if d < 1 else '<5' if d < 5 else '<16' if d < 16 else '<50' if d < 50 else '>=50' for d in durs)
    print(f'   顶层任务耗时分布: {dict(hist)}')

    # 每 100ms 一格
    print('   每 100ms:  忙ms / 顶层任务数 / 出帧(BeginMainFrame 类)')
    nb = int(span // 100000) + 1
    bb = [0.0] * nb
    bn = [0] * nb
    bf = [0] * nb
    for s, en in merged:
        i = int((s - t0) // 100000)
        while s < en and i < nb:
            cut = min(en, t0 + (i + 1) * 100000)
            bb[i] += (cut - s) / 1000
            s = cut
            i += 1
    for e in tops:
        i = int((max(e['ts'], t0) - t0) // 100000)
        if 0 <= i < nb:
            bn[i] += 1
    for e in evs:
        if 'BeginMainFrame' in e.get('name', '') or e.get('name') in ('BeginMainThreadFrame',):
            i = int((max(e['ts'], t0) - t0) // 100000)
            if 0 <= i < nb:
                bf[i] += 1
    for i in range(nb):
        print(f'     {i * 100:5d}ms  {bb[i]:6.1f}  {bn[i]:4d}  {bf[i]:3d}')

    # 子事件按名字汇总(只算窗口内的,非顶层)
    byname = defaultdict(lambda: [0, 0.0])
    js = defaultdict(lambda: [0, 0.0])
    dispatch = Counter()
    for e in evs:
        if is_top(e):
            continue
        n = e.get('name', '')
        d = e.get('dur', 0) / 1000
        byname[n][0] += 1
        byname[n][1] += d
        a = (e.get('args', {}) or {}).get('data', {}) or {}
        if n == 'FunctionCall':
            key = f'{(a.get("url") or "").split("/")[-1]}:{a.get("lineNumber")} {a.get("functionName") or "(anon)"}'
            js[key][0] += 1
            js[key][1] += d
        if n == 'EventDispatch':
            dispatch[a.get('type')] += 1
    top_names = sorted(byname.items(), key=lambda kv: -kv[1][1])[:25]
    print('   子事件按耗时 top25(名字: 次数 / 总ms):')
    for n, (c, d) in top_names:
        print(f'     {n:55s} {c:6d}  {d:8.1f}')
    print('   子事件按次数 top15:')
    for n, (c, d) in sorted(byname.items(), key=lambda kv: -kv[1][0])[:15]:
        print(f'     {n:55s} {c:6d}  {d:8.1f}')
    if js:
        print('   JS FunctionCall 按耗时 top15(文件:行 函数: 次数 / 总ms):')
        for k, (c, d) in sorted(js.items(), key=lambda kv: -kv[1][1])[:15]:
            print(f'     {k[:70]:70s} {c:5d} {d:8.1f}')
        print('   JS FunctionCall 按次数 top10:')
        for k, (c, d) in sorted(js.items(), key=lambda kv: -kv[1][0])[:10]:
            print(f'     {k[:70]:70s} {c:5d} {d:8.1f}')
    if dispatch:
        print(f'   EventDispatch 类型: {dict(dispatch.most_common(10))}')


# 名字里带 idle 的调度器事件(若录到了)
idle_named = Counter(e.get('name') for e in events if 'idle' in (e.get('name') or '').lower())
print(f'\n带 idle 字样的事件: {dict(idle_named.most_common(15))}')

# 同一批(同时申请同时触发)只取一个代表
seen = set()
reps = []
for w in sorted(waits, key=lambda x: -x['wait']):
    key = (w['pid'], round(w['fire'] / 5000))
    if key in seen:
        continue
    seen.add(key)
    reps.append(w)
    if len(reps) >= 3:
        break
for i, w in enumerate(reps):
    summarize(w, f'第 {i + 1} 长的等待')
