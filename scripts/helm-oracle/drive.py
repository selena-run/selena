"""逐键驱动真 helm。用法: drive.py OUT PROJ scenario.json -- emacs 命令…
scenario: {"名字": ["键", …]};"C-x b" 这类用空格分开,"text:abc" 是逐字输入,"!" 开头的键不存画面。
每个场景单独起一个 Emacs,互不影响。"""
import fcntl, json, os, pty, select, signal, struct, sys, termios, time, pathlib, shutil

NAMED = {'RET': b'\r', 'TAB': b'\t', 'DEL': b'\x7f', 'SPC': b' ', 'ESC': b'\x1b', 'C-SPC': b'\x00', '<up>': b'\x1b[A', '<down>': b'\x1b[B',
         '<right>': b'\x1b[C', '<left>': b'\x1b[D', '<next>': b'\x1b[6~', '<prior>': b'\x1b[5~', '<backtab>': b'\x1b[Z'}

def enc(k):
    if k in NAMED: return NAMED[k]
    if k.startswith('M-'): return b'\x1b' + enc(k[2:])
    if k.startswith('C-'): return bytes([ord(k[2:].upper()) & 0x1f]) if k[2:] != '/' else b'\x1f'
    return k.encode()

def pump(fd, secs, until=None):
    end = time.time() + secs; last = time.time()
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: os.read(fd, 65536); last = time.time()
            except OSError: return
        elif until is None and time.time() - last > 0.2: return
        if until and until(): return

def run(name, keys, out, proj, cmd):
    d = out / name; shutil.rmtree(d, ignore_errors=True); d.mkdir(parents=True)
    pid, fd = pty.fork()
    if pid == 0:
        os.environ.update(HELM_OUT=str(d), HELM_PROJ=str(proj), TERM='xterm-256color', HOME=str(out)); os.chdir(proj)
        os.execvp(cmd[0], cmd)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 140, 0, 0))
    steps = []
    try:
        n = 0
        def snap(label):
            nonlocal n
            n += 1; f = d / f'{n:03d}.json'
            for _ in range(3):
                os.kill(pid, signal.SIGUSR1); pump(fd, 4, f.exists)
                if f.exists(): break
            steps.append({'key': label, **(json.loads(f.read_text()) if f.exists() else {'error': 'no dump'})})
        pump(fd, 40, (d / 'ready').exists)  # screens.el 加载完写的
        pump(fd, 3)
        snap('(start)')
        for k in keys:
            quiet = k.startswith('!'); k = k[1:] if quiet else k
            if k.startswith('text:'):
                for c in k[5:]: os.write(fd, c.encode()); time.sleep(0.03)
            else:
                for part in k.split(' '): os.write(fd, enc(part)); time.sleep(0.05)
            pump(fd, 6); time.sleep(0.6 if 'ag' in name.split('-') else 0.15); pump(fd, 2)  # helm-ag 的 rg 是异步的,多等一会
            if not quiet: snap(k)
    finally:
        os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0); os.close(fd)
    (out / f'{name}.json').write_text(json.dumps(steps, ensure_ascii=False, indent=1))
    return steps

if __name__ == '__main__':
    out, proj, scen = map(lambda p: pathlib.Path(p).resolve(), sys.argv[1:4]); cmd = sys.argv[5:]
    only = os.environ.get('ONLY')
    from concurrent.futures import ProcessPoolExecutor
    todo = {n: k for n, k in json.loads(scen.read_text()).items() if not only or n in only.split(',')}
    # 每个场景用自己的一份项目:有的场景会新建 / 删文件
    copies = {}
    for n in todo:
        c = out.parent / 'projs' / n / 'proj'; shutil.rmtree(c.parent, ignore_errors=True); shutil.copytree(proj, c); copies[n] = c
    with ProcessPoolExecutor(6) as ex:  # 时间全花在等 Emacs 静下来,不吃 CPU
        jobs = {n: ex.submit(run, n, k, out, copies[n], cmd) for n, k in todo.items()}
        for n, j in jobs.items(): r = j.result(); print(n, len(r), 'errors', sum('error' in x for x in r))
