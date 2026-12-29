#!/bin/bash
# kindle-ctl.sh —— 通道 A（Kindle 用 USB 线插在 Mac 上、开着 USB 网络）的命令行工具。
#
# 插件要做的每一件「碰设备」的事，这里都有一条实测过的命令；插件可以直接调这个脚本，
# 也可以照着里面的 ssh 命令自己拼（逻辑都在下面，每个子命令十来行）。
#
#   kindle-ctl.sh net                 确保 Mac 这边的 USB 网卡是 192.168.2.1，并探 Kindle 的 22 端口
#   kindle-ctl.sh status              一行 JSON（电量、模式、最后显示的图…），字段见 ../README.md
#   kindle-ctl.sh push [-f] <png>     传图并显示；退出码照搬 show.sh：0 显示了 / 3 和屏上一样没刷 / 2 图不合规 / 1 忙或出错
#   kindle-ctl.sh time                用本机时间校准 Kindle 时钟（并写硬件时钟）
#   kindle-ctl.sh mode dash|normal|status
#   kindle-ctl.sh msg "ASCII 文字" [行]   在屏幕底部某一行（默认 39）叠一行字，不重画整屏
#   kindle-ctl.sh msg --clear         重画当前整屏，去掉叠上去的字
#   kindle-ctl.sh grab <out.png>      截 Kindle 帧缓冲（约 20–30 秒）
#   kindle-ctl.sh orient [portrait|landscape_left|landscape_right|toggle]
#                                     看/设方向(横放:landscape_left = 键盘在右,landscape_right = 键盘在左);
#                                     看板模式下立刻换成那个方向的图(要插件推过一次整套图)
#   kindle-ctl.sh keys start|stop|status|learn [cw|ccw] [秒]
#                                     看板模式下的按键监听;learn cw / learn ccw = 等你在 Kindle 上按一个键,
#                                     把它设成顺时针键 / 逆时针键(不给方向 = 旧式来回切的键)
#   kindle-ctl.sh lastkey             最近一次按键(「秒 设备 键码」),排查哪个键有没有被读到
#   kindle-ctl.sh batt [status|on <下限> <上限>|off]   电池保护:到上限停充、降到下限再充(README §6.8)
#   kindle-ctl.sh link [status|on|off]   断线换页:电脑断开后换成离线页(README §7.7)
#   kindle-ctl.sh deploy              把 ../device/dash/ 部署到 Kindle 的 /mnt/us/dash/（不覆盖 config 和 state/），再重起按键监听
#   kindle-ctl.sh sh '<命令>'          在 Kindle 上跑任意命令（PATH 已补上 /usr/sbin 等）
#
# 环境变量：KINDLE_HOST（默认 192.168.2.2）、KINDLE_MAC_IP（默认 192.168.2.1）、
#           KINDLE_NET_SERVICE（默认 "RNDIS/Ethernet Gadget"）、KINDLE_SSH_KEY（不给就用 ssh 默认密钥）、
#           KINDLE_DEVICE_DIR（deploy 的来源，默认本脚本旁边的 ../device/dash）
#
# 写给 macOS 自带的 bash 3.2：别用关联数组、${x,,}、mapfile。

set -u

HOST=${KINDLE_HOST:-192.168.2.2}
MAC_IP=${KINDLE_MAC_IP:-192.168.2.1}
SERVICE=${KINDLE_NET_SERVICE:-RNDIS/Ethernet Gadget}
HERE=$(cd "$(dirname "$0")" && pwd)
DEVICE_DIR=${KINDLE_DEVICE_DIR:-$HERE/../device/dash}

# Kindle 上的 dropbear 是 2015 年的，只会 SHA1 的 ssh-rsa：两个 +ssh-rsa 缺一个都连不上。
# 设备每次重刷 USBNetwork 主机密钥会变，所以不记 known_hosts（这条线只在一根 USB 线上，不过路由）。
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8
  -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
if [ -n "${KINDLE_SSH_KEY:-}" ]; then SSH_OPTS+=(-i "$KINDLE_SSH_KEY"); fi

# 远端非交互 shell 的 PATH 里没有 /usr/sbin（eips、mntroot、hwclock 都在那儿），每条都补上。
k() { ssh "${SSH_OPTS[@]}" "root@$HOST" "export PATH=\$PATH:/usr/sbin:/sbin:/mnt/us/usbnet/bin; $1"; }

die() { echo "kindle-ctl: $*" >&2; exit 1; }

md5_of() { if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi; }

# 单引号包起来传给远端 sh：里面的 ' 换成 '\''
squote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

cmd_net() {
  if [ "$(uname)" = Darwin ]; then
    if ! networksetup -listallnetworkservices 2>/dev/null | grep -qxF "$SERVICE"; then
      die "Mac 上没有「$SERVICE」这个网络服务：Kindle 没插、或者没开 USB 网络（Kindle 上 ;debugOn → ~usbNetwork，先拔线再切）"
    fi
    if networksetup -getinfo "$SERVICE" | grep -qxF "IP address: $MAC_IP"; then
      echo "net: $SERVICE 已是 $MAC_IP"
    else
      # 不需要 sudo（2026-12-20 在 Mac 上实测，管理员账号）
      networksetup -setmanual "$SERVICE" "$MAC_IP" 255.255.255.0 || die "networksetup -setmanual 失败"
      echo "net: 已把 $SERVICE 设为 $MAC_IP/24"
      sleep 2
    fi
    nc -z -G 3 "$HOST" 22 >/dev/null 2>&1 || die "连不上 $HOST:22（网卡有地址但 Kindle 没应答：线松了 / Kindle 重启后 USB 网络回到了 U 盘模式）"
  else
    nc -z -w 3 "$HOST" 22 >/dev/null 2>&1 || die "连不上 $HOST:22（非 macOS：本机网卡要自己配成 $MAC_IP/24）"
  fi
  echo "net: $HOST:22 可达"
}

cmd_push() {
  force=""
  if [ "${1:-}" = "-f" ]; then force="-f "; shift; fi
  f=${1:-}
  [ -n "$f" ] && [ -f "$f" ] || die "用法：push [-f] <600x800 灰度 PNG>"
  # 一条 ssh 连接里传 + 显示（show.sh 不读 stdin）；退出码就是 show.sh 的
  k "cat > /mnt/us/dash/inbox/push.png && rm -f /mnt/us/dash/state/away /mnt/us/dash/state/private && /mnt/us/dash/show.sh ${force}/mnt/us/dash/inbox/push.png" < "$f"
}

cmd_time() {
  # busybox 1.7 的 date 只认 MMDDhhmmYYYY.ss；Kindle 时区是 GMT+08:00（实测），所以直接传本机本地时间
  k "date $(date +%m%d%H%M%Y.%S) >/dev/null && hwclock -w && date '+%Y-%m-%d %H:%M:%S'"
}

cmd_msg() {
  if [ "${1:-}" = "--clear" ]; then k "/mnt/us/dash/msg.sh --clear"; return; fi
  [ -n "${1:-}" ] || die "用法：msg \"ASCII 文字\" [行] | msg --clear"
  k "/mnt/us/dash/msg.sh $(squote "$1") ${2:-}"
}

cmd_grab() {
  out=${1:-}
  [ -n "$out" ] || die "用法：grab <out.png>"
  k 'fbgrab /tmp/fb.png >/dev/null 2>&1 && cat /tmp/fb.png; rc=$?; rm -f /tmp/fb.png; exit $rc' > "$out" || die "fbgrab 失败"
  [ -s "$out" ] || die "截图是空的"
  echo "grab: $out ($(wc -c < "$out" | tr -d ' ') 字节)"
}

cmd_deploy() {
  [ -f "$DEVICE_DIR/show.sh" ] || die "找不到设备脚本目录：$DEVICE_DIR"
  # ustar：busybox 1.7 的 tar 不认 pax 扩展头；COPYFILE_DISABLE：别让 macOS 的 tar 塞 ._* 资源叉文件
  # config 和 state/ 不覆盖：config 是设备上的现场配置，state/ 是运行状态
  ( cd "$DEVICE_DIR" && COPYFILE_DISABLE=1 tar --format ustar --exclude ./config --exclude ./state -cf - . ) \
    | k 'mkdir -p /mnt/us/dash && cd /mnt/us/dash && tar -xf - && chmod +x *.sh && mkdir -p inbox state' \
    || die "传输失败"
  if ! k '[ -f /mnt/us/dash/config ]'; then
    k 'cat > /mnt/us/dash/config' < "$DEVICE_DIR/config" && echo "deploy: 设备上没有 config，已放默认的"
  fi
  # 核对：本地每个文件和设备上的 md5 要一致
  remote=$(k 'cd /mnt/us/dash && md5sum *.sh away/*.png')
  bad=0
  for f in "$DEVICE_DIR"/*.sh "$DEVICE_DIR"/away/*.png; do
    n=${f#"$DEVICE_DIR"/}; l=$(md5_of "$f")
    r=$(printf '%s\n' "$remote" | awk -v n="$n" '$2==n{print $1}')
    if [ "$l" = "$r" ]; then echo "deploy: ok   $n $l"; else echo "deploy: DIFF $n 本地 $l 设备 ${r:-无}"; bad=1; fi
  done
  [ $bad = 0 ] || die "有文件和设备上不一致"
  # 按键监听:跑着的那份内存里是旧函数,换了文件也还是旧行为。用新脚本 stop 一遍(连没登记的旧监听一起杀),
  # 原来在跑就再 start;原来没在跑的,看板模式下插件下一次照看会起
  k 'if /mnt/us/dash/keys.sh status | grep -q "^running"; then W=1; fi; /mnt/us/dash/keys.sh stop >/dev/null; if [ -n "$W" ]; then /mnt/us/dash/keys.sh start; else echo "没在跑"; fi' \
    | sed 's/^/deploy: 按键监听 /'
  # 换了脚本,上一次「这台显示不了」的离线包再给一次机会
  k 'rm -f /mnt/us/dash/state/scene.bad'
  # 断线换页(link.sh)同理:在跑就换成新的那份
  k 'if /mnt/us/dash/link.sh status | grep -q "^running"; then /mnt/us/dash/link.sh stop; /mnt/us/dash/link.sh ensure on; fi; /mnt/us/dash/link.sh status' \
    | sed 's/^/deploy: 断线换页 /'
}

sub=${1:-}
[ $# -gt 0 ] && shift
case "$sub" in
  net)    cmd_net ;;
  status) k /mnt/us/dash/status.sh ;;
  push)   cmd_push "$@" ;;
  time)   cmd_time ;;
  mode)   case "${1:-}" in dash|normal|status) k "/mnt/us/dash/mode.sh $1" ;; *) die "用法：mode dash|normal|status" ;; esac ;;
  msg)    cmd_msg "$@" ;;
  grab)   cmd_grab "$@" ;;
  orient) case "${1:-status}" in portrait|landscape_left|landscape_right|toggle|status) k "/mnt/us/dash/orient.sh ${1:-status}" ;; *) die "用法：orient portrait|landscape_left|landscape_right|toggle|status" ;; esac ;;
  keys)   case "${1:-}" in
            start|stop|status) k "/mnt/us/dash/keys.sh $1" ;;
            learn) d=""; case "${2:-}" in cw|ccw) d=$2; shift ;; esac
                   n=${2:-30}; case "$n" in *[!0-9]*|'') die "用法：keys learn [cw|ccw] [秒]" ;; esac
                   k "/mnt/us/dash/keys.sh learn $n $d" ;;
            *) die "用法：keys start|stop|status|learn [cw|ccw] [秒]" ;;
          esac ;;
  lastkey) k 'cat /mnt/us/dash/state/lastkey 2>/dev/null || echo "（还没读到过按键）"' ;;
  batt)   case "${1:-status}" in
            status) k '/mnt/us/dash/batt.sh status' ;;
            off)    k '/mnt/us/dash/batt.sh set off' ;;
            on)     case "${2:-}${3:-}" in ''|*[!0-9]*) die "用法：batt on <下限> <上限>" ;; esac
                    k "/mnt/us/dash/batt.sh set on $2 $3" ;;
            *)      die "用法：batt [status|on <下限> <上限>|off]" ;;
          esac ;;
  link)   case "${1:-status}" in
            status) k '/mnt/us/dash/link.sh status' ;;
            on|off) k "/mnt/us/dash/link.sh ensure $1; /mnt/us/dash/link.sh status" ;;
            *)      die "用法：link [status|on|off]" ;;
          esac ;;
  deploy) cmd_deploy ;;
  sh)     [ -n "${1:-}" ] || die "用法：sh '<命令>'"; k "$1" ;;
  *)      sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; [ -z "$sub" ] || exit 1 ;;
esac
