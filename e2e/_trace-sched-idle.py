"""诊断第三步:带 renderer.scheduler 的 trace 里,rIC 等得久的那段时间渲染调度器在干什么。

用法: python3 -I e2e/_trace-sched-idle.py <trace.json[.gz]> [阈值ms=200]
trace 由 _tooldetail-tokenize-diag.mjs 的 TD_TRACE=<file> 录(主进程 contentTracing)。
"""
import gzip
import json
import sys
from collections import Counter, defaultdict

path = sys.argv[1]
thr = float(sys.argv[2]) if len(sys.argv) > 2 else 200
op = gzip.open if path.endswith('.gz') else open
with op(path, 'rt', encoding='utf-8') as f:
    raw = json.load(f)
events = raw['traceEvents'] if isinstance(raw, dict) else raw
tname = {}
for e in events:
    if e.get('ph') == 'M' and e.get('name') == 'thread_name':
        tname[(e['pid'], e['tid'])] = e['args'].get('name')
ts0 = min(e['ts'] for e in events if e.get('ts'))
rel = lambda t: (t - ts0) / 1000

req, fire = {}, {}
for e in events:
    d = (e.get('args', {}) or {}).get('data', {}) or {}
    if e.get('name') == 'RequestIdleCallback':
        req[(e['pid'], d.get('id'))] = e
    elif e.get('name') == 'FireIdleCallback':
        fire[(e['pid'], d.get('id'))] = e
waits = [((fire[k]['ts'] - r['ts']) / 1000, r, fire[k]) for k, r in req.items() if k in fire]
waits.sort(key=lambda x: -x[0])
ws = sorted(x[0] for x in waits)
print(f'idle 回调 {len(ws)} 次, p50={ws[len(ws) // 2]:.0f} p90={ws[int(len(ws) * .9)]:.0f} max={ws[-1]:.0f}ms, >{thr:.0f}ms 的 {sum(1 for x in ws if x > thr)} 次')
if not waits:
    sys.exit()
pid = waits[0][1]['pid']
P = sorted((e for e in events if e.get('pid') == pid and 'ts' in e), key=lambda e: e['ts'])

KEY = {
    'SetIdlePeriodState', 'MainThreadSchedulerImpl::WillBeginFrame', 'Scheduler::BeginMainFrameAborted',
    'ProxyMain::BeginMainFrame::commit', 'ProxyMain::RequestBeginMainFrameNotExpected',
    'MainThreadSchedulerImpl::DispatchRequestBeginMainFrameNotExpected', 'EnableLongIdlePeriod', 'LongIdlePeriodPaused',
    'RunningIdleTask', 'FireIdleCallback', 'RequestIdleCallback', 'is_gesture_active',
}


def short(e):
    a = e.get('args', {}) or {}
    n = e['name']
    if n == 'SetIdlePeriodState':
        return f'idle: {a.get("old_state")} → {a.get("new_state")}'
    if n == 'Scheduler::BeginMainFrameAborted':
        return f'BMF aborted {str(a.get("reason")).split("::")[-1]}'
    if n == 'ProxyMain::RequestBeginMainFrameNotExpected':
        return f'RequestBMFNotExpected paused={a.get("paused")}'
    if n == 'MainThreadSchedulerImpl::DispatchRequestBeginMainFrameNotExpected':
        return f'DispatchBMFNotExpected has_tasks={a.get("has_tasks")}'
    if n == 'MainThreadSchedulerImpl::WillBeginFrame':
        return 'WillBeginFrame'
    if n == 'ProxyMain::BeginMainFrame::commit':
        return 'commit'
    if n == 'is_gesture_active':
        return f'is_gesture_active={a}'
    return n


done = set()
shown = 0
for w, r, fe in waits:
    if w < thr or shown >= 3:
        break
    key = round(fe['ts'] / 5000)
    if key in done:
        continue
    done.add(key)
    shown += 1
    t0, t1 = r['ts'], fe['ts']
    win = [e for e in P if t0 <= e['ts'] <= t1]
    c = Counter()
    states = Counter()
    idle_ms = 0.0
    open_b = None
    for e in win:
        n = e.get('name')
        if n in KEY and e.get('ph') in ('X', 'I', 'b', 'n'):
            c[short(e) if n != 'SetIdlePeriodState' else 'SetIdlePeriodState'] += 1
        if n == 'SetIdlePeriodState':
            a = e.get('args', {}) or {}
            states[a.get('new_state')] += 1
        if n == 'MainThreadSchedulerIdlePeriod':
            if e.get('ph') == 'b':
                open_b = e['ts']
            elif e.get('ph') == 'e' and open_b is not None:
                idle_ms += (e['ts'] - open_b) / 1000
                open_b = None
    print(f'\n== 等 {w:.0f}ms  [{rel(t0):.0f}, {rel(t1):.0f}]ms ==')
    print(f'   处在 idle period 里的总时长 {idle_ms:.1f}ms;进入各状态次数 {dict(states)}')
    for k, v in sorted(c.items(), key=lambda kv: -kv[1]):
        print(f'   {v:5d}  {k}')
    # 时间线:状态切换的那些事件,相邻重复折叠
    print('   时间线(相对申请 ms;相邻同类折叠):')
    last, rep, lines = None, 0, []
    for e in [e for e in P if t0 - 30000 <= e['ts'] <= t1 + 5000 and e.get('name') in KEY and e.get('ph') in ('X', 'I', 'n')]:
        s = short(e)
        th = tname.get((e['pid'], e['tid']), '?')
        lab = f'{th[:14]:14s} {s}'
        if lab == last:
            rep += 1
            continue
        if last is not None and rep:
            lines.append(f'{"":10s}   …同上 ×{rep}')
        rep = 0
        last = lab
        lines.append(f'{rel(e["ts"]) - rel(t0):9.1f}  {lab}')
    if rep:
        lines.append(f'{"":10s}   …同上 ×{rep}')
    for l in lines[:120]:
        print('   ', l)
    if len(lines) > 120:
        print(f'    … 共 {len(lines)} 行,截断')
