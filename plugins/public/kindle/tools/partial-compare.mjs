// partial-compare.mjs —— 在真机上核对 show.sh 用的是哪种刷新（要先 kindle-ctl.sh deploy）。约 15 秒。
// 在看板和同方向的「转到头了」那张之间来回换，每次读屏幕控制器最近的命令：0x0035 = 局部，0x0033 = 整屏。
// 跑完屏上是原来那张看板。锁屏页、离线页、普通模式不跑。
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const CTL = fileURLToPath(new URL('./kindle-ctl.sh', import.meta.url))
const script = `
. /mnt/us/dash/common.sh
if framework_running || [ -n "$(scene_kind)" ] || [ -f "$STATE/private" ]; then echo "屏上不是看板，不跑"; exit 2; fi
O=$(orientation)
A=/tmp/pc.a.png; B=/tmp/pc.b.png
cp "$STATE/current.png" $A
cp "$STATE/set/$O"_edge.png $B 2>/dev/null || { echo "没有 $O 的提示图，不跑"; exit 2; }
up() { cut -d' ' -f1 /proc/uptime; }
one() {
  a=$(up); r=$("$DASH/show.sh" "$@"); b=$(up)
  c=
  for i in 1 2 3 4 5 6; do
    c="$c $(cat /proc/eink_fb/recent_commands | grep -o '0x003[3-6]$' | tail -n 1)"
    usleep 100000
  done
  echo "$O | $* | $r | $a..$b | 命令:$c | paint=$(cat "$STATE/paint")"
  sleep 1
}
one -f $B
one $A
one $B
one $A
one $B
one -f $A
one $B
one $A
rm -f $A $B
`
const r = execFileSync('bash', [CTL, 'sh', 'sh -s'], { input: script, stdio: ['pipe', 'pipe', 'inherit'] })
console.log(r.toString())
