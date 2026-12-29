"""诊断:DevTools trace 里,出卡顿的那个渲染进程中到底挂了几个页面 / widget(layer tree)。

用法: python3 -I e2e/_trace-widgets.py <trace.json[.gz]>
同一个渲染进程共享一个主线程调度器:别的 widget 每帧要帧,也会把这边的 idle period 结束掉。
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
ts0 = min(e['ts'] for e in events if e.get('ts'))
pname, tname = {}, {}
for e in events:
    if e.get('ph') == 'M':
        if e.get('name') == 'process_name':
            pname[e['pid']] = e['args'].get('name')
        elif e.get('name') == 'thread_name':
            tname[(e['pid'], e['tid'])] = e['args'].get('name')
print('进程:', {p: n for p, n in pname.items()})

ric_pid = Counter(e['pid'] for e in events if e.get('name') == 'RequestIdleCallback')
print('RequestIdleCallback 所在 pid:', dict(ric_pid))

print('\n== frames(TracingStartedInBrowser / FrameCommittedInBrowser / 其他带 frame url 的) ==')
frames = {}
for e in events:
    d = (e.get('args', {}) or {}).get('data', {}) or {}
    if e.get('name') == 'TracingStartedInBrowser':
        for fr in d.get('frames', []) or []:
            frames[fr.get('frame')] = (fr.get('processId'), (fr.get('url') or '')[:100], fr.get('parent'))
    elif e.get('name') in ('FrameCommittedInBrowser', 'CommitLoad') and d.get('frame'):
        frames[d['frame']] = (d.get('processId') or e['pid'], (d.get('url') or '')[:100], d.get('parent'))
for f, v in frames.items():
    print(f'  {f}  pid={v[0]} parent={v[2]}  {v[1]}')

frame_of = Counter()
for e in events:
    d = (e.get('args', {}) or {}).get('data', {}) or {}
    if isinstance(d, dict) and d.get('frame'):
        frame_of[(e['pid'], d['frame'])] += 1
print('\n== 各 pid 里出现过的 frame id(事件数) ==')
for (p, f), n in frame_of.most_common(20):
    print(f'  pid={p} {f} ×{n}  url={frames.get(f, ("?", "?"))[1]}')

print('\n== 各 pid 的 layerTreeId(主线程 Commit / SetLayerTreeId 参数) ==')
lt = defaultdict(Counter)
for e in events:
    a = e.get('args', {}) or {}
    d = a.get('data', {}) if isinstance(a.get('data'), dict) else {}
    lid = a.get('layerTreeId', d.get('layerTreeId'))
    if lid is not None:
        lt[e['pid']][(e.get('name'), lid)] += 1
for p, c in lt.items():
    print(f'  pid={p} {pname.get(p)}:')
    for (n, lid), k in sorted(c.items(), key=lambda kv: (str(kv[0][1]), -kv[1])):
        print(f'     layerTreeId={lid}  {n} ×{k}')

print('\n== 各 pid 每个线程的 BeginMainThreadFrame / Commit 数 ==')
c = Counter()
for e in events:
    if e.get('name') in ('BeginMainThreadFrame', 'Commit', 'BeginFrame', 'RequestMainThreadFrame', 'NeedsBeginFrameChanged'):
        c[(e['pid'], tname.get((e['pid'], e['tid'])), e['name'])] += 1
for k, v in sorted(c.items()):
    print(f'  {v:6d}  {k}')
