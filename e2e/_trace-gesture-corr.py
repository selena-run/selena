#!/usr/bin/env python3
"""rIC 等待时长 vs 距上次滚动手势的间隔 —— 判「滚动后 2s 内 rIC 被压住」用。

    python3 -I e2e/_trace-gesture-corr.py <contentTracing 录的 trace.json> <渲染进程 pid>

见 设计文档。trace 要带 cc/input/benchmark 这几个
category(EventLatency 的 event_type 从那儿来)。按行流式读,1GB+ 的 trace 也不用整个 load。

判据:如果是同一个原因,最长的那批等待里「触发时刻 − 最后一次滚动」会扎堆在 ~2000ms。
"""
import bisect
import collections
import json
import sys

src, pid = sys.argv[1], int(sys.argv[2])
tag = '"pid":%d' % pid
ts0 = None
scroll, req, pairs = [], {}, []
with open(src) as f:
    for line in f:
        if tag not in line.replace(' ', ''):
            continue
        try:
            e = json.loads(line.strip().rstrip(','))
        except ValueError:
            continue
        t = e.get('ts')
        if t and (ts0 is None or t < ts0):
            ts0 = t
        n = e.get('name')
        if n == 'EventLatency' and e.get('ph') == 'b':
            ty = e.get('args', {}).get('event_latency', {}).get('event_type', '')
            if 'SCROLL' in ty:
                scroll.append(t)
        elif n == 'RequestIdleCallback':
            req[e['args']['data']['id']] = t
        elif n == 'FireIdleCallback':
            d = e['args']['data']
            if d.get('id') in req and not d.get('timedOut'):
                pairs.append((req[d['id']], t))

ms = lambda t: (t - ts0) / 1000
scroll.sort()


def last_before(t):
    i = bisect.bisect_right(scroll, t) - 1
    return scroll[i] if i >= 0 else None


rows = []
for a, b in pairs:
    ga, gb = last_before(a), last_before(b)
    rows.append(((b - a) / 1000, (a - ga) / 1000 if ga else None, (b - gb) / 1000 if gb else None, ms(a)))
print('非超时 rIC %d 次,滚动手势事件 %d 个' % (len(rows), len(scroll)))
for name, sel in (('申请时 2s 内滚过', lambda r: r[1] is not None and r[1] < 2000),
                  ('申请时 2s 内没滚', lambda r: r[1] is None or r[1] >= 2000)):
    L = sorted(r[0] for r in rows if sel(r))
    if L:
        print('%s  n=%d p50=%.0f p90=%.0f max=%.0f  >300ms:%d' % (
            name, len(L), L[len(L) // 2], L[int(len(L) * .9)], L[-1], sum(v > 300 for v in L)))
print('\n最长 15 次:  等待ms  申请时距上次滚动ms  触发时刻-上次滚动ms  申请时刻ms')
for w, da, db, at in sorted(rows, reverse=True)[:15]:
    f = lambda v: '-' if v is None else '%.0f' % v
    print('  %6.0f  %10s  %10s   @%.0f' % (w, f(da), f(db), at))
h = collections.Counter(round(db / 50) * 50 for w, _, db, _ in rows if w > 300 and db is not None)
print('\n等待>300ms 的:触发时刻 - 最后一次滚动 分布(50ms 桶):', sorted(h.items()))
