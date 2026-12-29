"""把 drive.py 的结果打成人能看的文字。show.py 文件… [--max N]"""
import json, re, sys
P = re.compile(r'/home/[^ \'"]*?/projs/[^/]+/proj/')
_print = print
def print(*x): _print(P.sub('~P/', ' '.join(map(str, x))))
mx = 30; a = sys.argv[1:]
if '--max' in a: i = a.index('--max'); mx = int(a[i+1]); del a[i:i+2]
for f in a:
    print('=' * 20, f)
    for s in json.load(open(f)):
        if 'error' in s: print('---', s['key'], 'ERROR', s['error']); continue
        print(f"--- [{s['key']}] alive={s['alive']} buf={s['buffer']} pat={s['pattern']!r} mini={s['minibuffer']!r} msg={s['message']!r}")
        print('    win', ' '.join(f"{w['buf']}@{w['line']}(h{w['h']})" for w in s['windows']))
        if s['header']: print('    HDR', s['header'].strip()[:150])
        if s['mode']: print('    ML ', s['mode'].strip()[:200])
        ls = [l for l in (s['lines'] or []) if not l['invisible']]
        for l in ls[:mx]:
            print('   ', '>' if l['sel'] else ' ', '*' if l['mark'] else ' ', '#' if l['header'] else ' ', l['text'][:130])
        if len(ls) > mx: print('      …共', len(ls))
