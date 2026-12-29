#!/usr/bin/env python3
"""把 dump.el 导出的菜单与键位压成 src/shared/magit/spec.gen.ts。在仓库根跑。"""
import json, re
O = '.selena-out/magit-oracle/out/'
T = json.load(open(O + 'transients.json')); # 导出时子表在前、父表在后,同一个键出现两次:留第一个(子表盖过父表)。
def first_wins(ps):
    d = {}
    for k, v in ps: d.setdefault(k, v)
    return d
K = json.load(open(O + 'keymaps.json'), object_pairs_hook=first_wins)
lisp = lambda s: re.findall(r'"([^"]*)"', s or '')
COND = {'(magit-get "core.excludesfile")': 'core.excludesfile', 'magit-git-version>= "2.29"': None, 'magit-git-version< "2.33.0"': 'never',
        'magit-git-version>= "2.38.0"': None, 'magit-branch-direct-configure (transient-scope)': 'branch-scope', 'magit-remote-direct-configure (transient-scope)': 'remote-scope'}
def cond(x):
    for k in ('if', 'if-not', 'if-non-nil', 'if-nil', 'if-derived', 'if-not-derived', 'if-mode', 'if-not-mode'):
        v = x.get(k)
        if not v: continue
        for pat, name in COND.items():
            if pat in v: return name
        v = v.strip('()')
        neg = k in ('if-not', 'if-nil', 'if-not-derived', 'if-not-mode')
        return ('!' if neg else '') + ('mode:' if 'mode' in k or 'derived' in k else '') + v
    return None
VARD = {'d': 'branch.<branch>.description'}
def item(m, x):
    c = x['command']; o = x.get('oclass') or ''; cls = x['class']; a = x.get('argument')
    r = {'k': re.sub(r'\s+', ' ', x['key'].strip()) if ' ' in x['key'].strip() else x['key'].strip(), 'c': re.sub(r'^transient:', '', c), 'd': x.get('desc') or ''}
    # `fu` 这种两键连写拆开
    if re.fullmatch(r'[a-z]{2}', r['k']) and 'jump-to' in c: r['k'] = ' '.join(r['k'])
    if m == 'magit-status-jump' and x['key'].endswith(' '): r['k'] = x['key'][0] + ' SPC'
    if x.get('level') is not None and x['level'] != 4: r['l'] = x['level']
    if x['key'] != r['k']: r['p'] = x['key']
    if x.get('variable'):
        r['t'] = 'var'; r['v'] = x['variable']; r['d'] = r['d'] or x['variable']
        if ':global-' in c or 'magit-global' in c: r['v'] = 'global:' + r['v']
    elif 'upstream' in o: r['t'] = 'var'; r['v'] = 'upstream'; r['d'] = 'branch.%s.merge'
    elif 'files' in o: r['t'] = 'files'; r['a'] = '--'
    elif o == 'transient-switches':
        r['t'] = 'choice'; r['a'] = '--%s-order'
    elif 'option' in o or cls == 'transient-option' or (a and a.endswith('=')): r['t'] = 'option'; r['a'] = a
    elif a: r['t'] = 'switch'; r['a'] = a
    if x.get('choicevals') and x['choicevals'].startswith('('):
        ch = lisp(x['choicevals'])
        if ch and 'list-remotes' not in (x.get('choices') or ''): r['ch'] = ch
        elif 'list-remotes' in (x.get('choices') or ''): r['r'] = 'magit-list-remotes'
    if x.get('reader'): r['r'] = x['reader']
    if x.get('allow-empty'): r['e'] = True
    if x.get('transient') == 't' and not r.get('t'): r['stay'] = True
    i = cond(x)
    if i: r['if'] = i
    return r
def kids(m, ch):
    out = []
    for x in ch or []:
        if x['kind'] == 'suffix': out.append(item(m, x))
        elif x['kind'] == 'other': out.append(None)
    return out
def group(m, x):
    if x['kind'] == 'include': return [g for y in x['children'] for g in group(m, y)]
    if x['kind'] != 'group': return []
    r = {}
    if x.get('desc') is not None: r['d'] = x['desc']
    if x.get('level') is not None and x['level'] != 4: r['l'] = x['level']
    i = cond(x)
    if i: r['if'] = i
    if x.get('class') == 'transient-subgroups': r['sub'] = True
    ch = x['children'] or []
    if any(y['kind'] in ('group', 'include') for y in ch): r['cols'] = [g for y in ch for g in group(m, y)]
    else: r['items'] = kids(m, ch)
    return [r]
menus = {}
for m, v in T.items():
    e = {}
    if v['value']: e['value'] = lisp(v['value'])
    if v['incompatible']: e['inc'] = [lisp(z) for z in re.findall(r'\(("[^()]*")\)', v['incompatible'])]
    gs = []; loose = []
    for x in v['layout']:
        if x['kind'] == 'suffix': loose.append(item(m, x))
        else: gs += group(m, x)
    if loose: gs.append({'items': loose})
    e['groups'] = gs; menus[m] = e
DEF = {'magit-log': ['-n256', '--graph', '--decorate'], 'magit-diff': ['--no-ext-diff', '--stat'], 'magit-show-refs': [], 'magit-patch-create': []}
for m, v in DEF.items(): menus[m].setdefault('value', v)
menus['magit-log-refresh']['value'] = DEF['magit-log']; menus['magit-diff-refresh']['value'] = DEF['magit-diff']
def nk(k):
    k = k.replace('<return>', 'RET').replace('<tab>', 'TAB')
    k = re.sub(r'^ESC (\S+)$', lambda z: 'M-' + z[1], k)
    return k.replace('M-TAB', 'M-TAB')
maps = {}
for m, v in K.items():
    if not isinstance(v, dict) or 'repolist' in m or 'minibuffer' in m: continue
    d = {}
    for k, c in v.items():
        if not c or 'menu-bar' in k or 'menu-item' in c or 'mode-line' in k or 'mouse' in k or 'fringe' in k: continue
        if k.startswith('('): continue
        z = re.match(r'<remap> <(.*)>$', k)
        d[('remap:' + z[1]) if z else nk(k)] = c
    maps[m] = d
base = maps['magit-mode-map']
for m, d in maps.items():
    if m.endswith('-mode-map') and m != 'magit-mode-map' and len(set(d.items()) & set(base.items())) > 60:
        maps[m] = {k: c for k, c in d.items() if base.get(k) != c}
f = open('src/shared/magit/spec.gen.ts', 'w')
f.write('// 由 scripts/magit-oracle/gen-spec.py 从真 magit 4.5.0 导出,别手改。\nimport type { Keymap, Menu } from \'./spec-types\'\n\nexport const MENUS: Record<string, Menu> = {\n')
js = lambda o: json.dumps(o, ensure_ascii=False, separators=(',', ':'))
def wg(g, ind):
    p = '  ' * ind; h = {k: v for k, v in g.items() if k not in ('items', 'cols')}; s = p + '{' + (js(h)[1:-1] + ',' if h else '')
    if 'cols' in g: return s + '"cols":[\n' + ',\n'.join(wg(y, ind + 1) for y in g['cols']) + ']}'
    return s + '"items":[\n' + ',\n'.join(p + '  ' + js(y) for y in g['items']) + ']}'
f.write(',\n'.join('  ' + js(m) + ': {' + ''.join(js(k) + ':' + js(v[k]) + ',' for k in ('value', 'inc') if k in v) + '"groups":[\n' + ',\n'.join(wg(g, 2) for g in v['groups']) + ']}' for m, v in menus.items()))
f.write('\n}\n\nexport const KEYMAPS: Record<string, Keymap> = {\n')
f.write(',\n'.join('  ' + js(m) + ': ' + js(d) for m, d in maps.items()) + '\n}\n')
print(len(menus), 'menus', len(maps), 'maps', sum(len(d) for d in maps.values()), 'keys')
