"""诊断第二步:idle 等最久的那段里,每一帧到底发生了什么、谁在要帧、那几百个小任务是什么。

用法: python3 -I e2e/_trace-idle-starve2.py <Trace-*.json[.gz]>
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

tname, pname = {}, {}
for e in events:
    if e.get('ph') == 'M':
        if e.get('name') == 'thread_name':
            tname[(e['pid'], e['tid'])] = e['args'].get('name')
        elif e.get('name') == 'process_name':
            pname[e['pid']] = e['args'].get('name')

ts0 = min(e['ts'] for e in events if e.get('ts'))
rel = lambda t: (t - ts0) / 1000

req, fire = {}, {}
for e in events:
    n = e.get('name')
    d = (e.get('args', {}) or {}).get('data', {}) or {}
    if n == 'RequestIdleCallback':
        req[(e['pid'], d.get('id'))] = e
    elif n == 'FireIdleCallback':
        fire[(e['pid'], d.get('id'))] = e
waits = sorted((((fire[k]['ts'] - r['ts']) / 1000, r, fire[k]) for k, r in req.items() if k in fire), key=lambda x: x[0])
w, r, fe = waits[-1]
pid, tid = r['pid'], r['tid']
t0, t1 = r['ts'], fe['ts']
print(f'最长等待 {w:.1f}ms  [{rel(t0):.0f}, {rel(t1):.0f}]ms  pid={pid}')


def stack_str(d, k=4):
    st = d.get('stackTrace') or []
    return ' < '.join(f'{(s.get("functionName") or "(anon)")}@{(s.get("url") or "").split("/")[-1]}:{s.get("lineNumber")}' for s in st[:k])


print('\n== RequestIdleCallback 申请方(整段录制) ==')
c = Counter(stack_str((e.get('args', {}) or {}).get('data', {}) or {}, 3) for e in req.values())
for k, n in c.most_common(8):
    print(f'  {n:4d}  {k[:200]}')

# ── 谁在要帧:RequestAnimationFrame 的调用栈 ─────────────────────────
def in_win(e, a=t0, b=t1):
    return a <= e.get('ts', 0) <= b


main = [e for e in events if e.get('pid') == pid and e.get('tid') == tid and 'ts' in e]
main.sort(key=lambda e: e['ts'])
print('\n== 窗口内 RequestAnimationFrame 调用栈 ==')
c = Counter(stack_str((e.get('args', {}) or {}).get('data', {}) or {}) for e in main if e.get('name') == 'RequestAnimationFrame' and in_win(e))
for k, n in c.most_common(10):
    print(f'  {n:4d}  {k[:260]}')
print('\n== 整段录制里 RequestAnimationFrame 调用栈(按出现次数) ==')
c = Counter(stack_str((e.get('args', {}) or {}).get('data', {}) or {}, 3) for e in main if e.get('name') == 'RequestAnimationFrame')
for k, n in c.most_common(10):
    print(f'  {n:4d}  {k[:260]}')

# rAF 链从什么时候开始、到什么时候停
rafs = [e for e in main if e.get('name') == 'RequestAnimationFrame']
if rafs:
    gaps = []
    runs = []
    s = rafs[0]['ts']
    p = s
    for e in rafs[1:]:
        if e['ts'] - p > 40000:
            runs.append((s, p))
            s = e['ts']
        p = e['ts']
    runs.append((s, p))
    print('\n== rAF 连续段(相邻 <40ms 算一段) ==')
    for a, b in runs:
        n = sum(1 for e in rafs if a <= e['ts'] <= b)
        mark = ' ← 覆盖最长等待' if a <= t1 and b >= t0 else ''
        print(f'  [{rel(a):7.0f}, {rel(b):7.0f}]ms  {(b - a) / 1000:6.0f}ms  {n} 次{mark}')

print('\n== ScheduleStyleRecalculation 来源(窗口内) ==')
c = Counter(stack_str((e.get('args', {}) or {}).get('data', {}) or {}, 3) for e in main if e.get('name') == 'ScheduleStyleRecalculation' and in_win(e))
for k, n in c.most_common(10):
    print(f'  {n:4d}  {k[:260]}')

# ── FireAnimationFrame 里跑的 JS ─────────────────────────────────────
print('\n== 窗口内 FireAnimationFrame 子 FunctionCall ==')
fafs = [e for e in main if e.get('name') == 'FireAnimationFrame' and e.get('ph') == 'X' and in_win(e)]
c = defaultdict(lambda: [0, 0.0])
for fa in fafs:
    a, b = fa['ts'], fa['ts'] + fa.get('dur', 0)
    for e in main:
        if e.get('name') == 'FunctionCall' and e.get('ph') == 'X' and a <= e['ts'] <= b:
            d = (e.get('args', {}) or {}).get('data', {}) or {}
            k = f'{d.get("functionName") or "(anon)"}@{(d.get("url") or "").split("/")[-1]}:{d.get("lineNumber")}:{d.get("columnNumber")}'
            c[k][0] += 1
            c[k][1] += e.get('dur', 0) / 1000
for k, (n, ms) in sorted(c.items(), key=lambda kv: -kv[1][0])[:10]:
    print(f'  {n:4d}  {ms:7.1f}ms  {k}')

# ── 逐帧:BeginMainThreadFrame 之后有没有 Commit,帧之间主线程忙多久 ────
print('\n== 逐帧(窗口内主线程):帧号 时刻 有无Commit 本帧内顶层任务数/忙ms ==')
def is_top(e):
    cat = e.get('cat', '')
    return e.get('ph') == 'X' and ('toplevel' in cat.split(',') or e.get('name') in ('ThreadControllerImpl::RunTask', 'RunTask'))


tops = [e for e in main if is_top(e)]
bmf = [e for e in main if e.get('name') == 'BeginMainThreadFrame' and in_win(e, t0 - 20000, t1 + 20000)]
commits = [e for e in main if e.get('name') == 'Commit' and in_win(e, t0 - 20000, t1 + 40000)]
for i, b in enumerate(bmf):
    nxt = bmf[i + 1]['ts'] if i + 1 < len(bmf) else b['ts'] + 17000
    cm = [x for x in commits if b['ts'] <= x['ts'] < nxt]
    tt = [x for x in tops if b['ts'] <= x['ts'] < nxt]
    busy = sum(x.get('dur', 0) for x in tt) / 1000
    # 本帧 commit 之后到下一帧开始,主线程空着的最长一段
    after = cm[-1]['ts'] + cm[-1].get('dur', 0) if cm else None
    free = None
    if after:
        last = after
        free = 0
        for x in tt:
            if x['ts'] >= after:
                free = max(free, x['ts'] - last)
                last = max(last, x['ts'] + x.get('dur', 0))
        free = max(free, nxt - last) / 1000
    print(f'  {rel(b["ts"]):8.1f}ms  commit={"Y" if cm else "-"}  任务 {len(tt):3d} 忙 {busy:5.1f}ms  commit后最长空闲 {free if free is None else round(free, 1)}ms')

# ── 那几百个小顶层任务是什么 ─────────────────────────────────────────
print('\n== 窗口内顶层任务:名字 + 参数(按次数) ==')
c = defaultdict(lambda: [0, 0.0])
argkeys = Counter()
for e in tops:
    if not in_win(e):
        continue
    a = e.get('args', {}) or {}
    argkeys.update(a.keys())
    k = e.get('name') + ' ' + json.dumps({kk: vv for kk, vv in a.items() if kk != 'data'}, ensure_ascii=False)[:160]
    c[k][0] += 1
    c[k][1] += e.get('dur', 0) / 1000
for k, (n, ms) in sorted(c.items(), key=lambda kv: -kv[1][0])[:20]:
    print(f'  {n:4d} {ms:7.1f}ms  {k}')
print(f'  顶层任务 args 键: {dict(argkeys)}')

# 每个小顶层任务里的第一个子事件名
print('\n== 窗口内 <0.1ms 顶层任务里的首个子事件 ==')
c = Counter()
for e in tops:
    if not in_win(e) or e.get('dur', 0) >= 100:
        continue
    a, b = e['ts'], e['ts'] + e.get('dur', 0)
    kids = [x for x in main if x is not e and a <= x['ts'] <= b and x.get('name') not in ('ThreadControllerImpl::RunTask',)]
    c[kids[0].get('name') if kids else '(无子事件)'] += 1
for k, n in c.most_common(15):
    print(f'  {n:4d}  {k}')

# ── 窗口内全部事件名(任何 ph)按次数 —— 找带 Abort / NotExpected / Idle 的 ──
print('\n== 窗口内渲染进程所有线程:名字含 abort/expect/idle/deadline/scheduler 的事件 ==')
c = Counter()
for e in events:
    if e.get('pid') != pid or not in_win(e, t0 - 50000, t1 + 50000):
        continue
    n = e.get('name') or ''
    if any(s in n.lower() for s in ('abort', 'expect', 'idle', 'deadline', 'schedul', 'nodamage', 'noupdate', 'skip')):
        c[(tname.get((e['pid'], e['tid'])), n, e.get('ph'))] += 1
for k, n in c.most_common(30):
    print(f'  {n:4d}  {k}')

print('\n== 录制里出现过的 category(含 scheduler 的) ==')
cats = Counter()
for e in events:
    for cc in (e.get('cat') or '').split(','):
        cats[cc] += 1
print(' ', {k: v for k, v in cats.items() if 'sched' in k or 'idle' in k or 'cc' in k.split('.')})
