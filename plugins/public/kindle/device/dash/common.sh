# /mnt/us/dash/common.sh —— 各脚本共用（busybox 1.7.2 ash）
PATH=/usr/sbin:/sbin:/usr/bin:/bin:/mnt/us/usbnet/bin
export PATH
DASH=/mnt/us/dash
STATE=$DASH/state
mkdir -p "$STATE" "$DASH/inbox"

# 默认配置，config 覆盖
PULL_URL=""
TIME_URL=""
INTERVAL_MIN=5
ACTIVE_HOURS=""
OFFLINE_AFTER_MIN=30
FETCH_TIMEOUT=30
[ -f "$DASH/config" ] && . "$DASH/config"

now_s() { date +%s; }
now_hm() { date +%H:%M; }

log() {
    echo "$(date '+%m-%d %H:%M:%S') [$(basename "$0")] $*" >> "$STATE/dash.log"
    # 只留最后 300 行
    if [ "$(wc -l < "$STATE/dash.log")" -gt 400 ]; then
        tail -n 300 "$STATE/dash.log" > "$STATE/dash.log.tmp" && mv "$STATE/dash.log.tmp" "$STATE/dash.log"
    fi
}

# mkdir 锁（没有 flock）；超过 120 秒的锁视为残留
lock() {
    L="$STATE/lock.$1"
    if ! mkdir "$L" 2>/dev/null; then
        t=$(cat "$L/t" 2>/dev/null || echo 0)
        if [ $(( $(now_s) - t )) -gt 120 ]; then
            rm -rf "$L"; mkdir "$L" 2>/dev/null || return 1
        else
            return 1
        fi
    fi
    now_s > "$L/t"
    LOCKDIR="$L"
    trap 'rm -rf "$LOCKDIR"' EXIT INT TERM
    return 0
}

framework_running() { pidof cvm >/dev/null 2>&1; }

# 电脑断开了、屏上是离线页(link.sh 立,present.sh 撤)
is_away() { [ -f "$STATE/away" ]; }

# 锁屏页 / 离线页这会儿该是哪一张:「YYYYMMDD HH MM」,MM 按 5 分钟取整(离线包就是这么分的)
scene_slot() {
    set -- $(date '+%Y%m%d %H %M')
    _m=$((${3#0} / 5 * 5))
    [ $_m -lt 10 ] && _m=0$_m
    echo "$1 $2 $_m"
}

# 手上有离线包,而且没发现它在这台上显示不了
scene_usable() {
    [ -s "$STATE/scene/pack.md5" ] && [ "$(cat "$STATE/scene.bad" 2>/dev/null)" != "$(cat "$STATE/scene/pack.md5")" ]
}

# 屏上该是可爱页时输出 away / lock,否则空:电脑断开了是 away;插件让锁屏页由这边自己走(scene.sh lock)是 lock
scene_kind() {
    if is_away; then echo away
    elif [ "$(cat "$STATE/private" 2>/dev/null)" = scene ]; then echo lock
    fi
}

# 方向(README §3.4):portrait / landscape_left / landscape_right,存在 state/orientation;没有或认不出 = portrait
orientation() {
    _o=$(cat "$STATE/orientation" 2>/dev/null)
    case "$_o" in portrait|landscape_left|landscape_right) echo "$_o" ;; *) echo portrait ;; esac
}
