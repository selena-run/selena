#!/bin/sh
# keys.sh start|stop|status   看板模式下的按键监听(README §3.4 的 I1):按方向键在竖放和横放之间切
# keys.sh learn [秒] [cw|ccw] 等下一次按键,把它记成转屏键(默认等 30 秒)。输出 learned <键码> [cw|ccw] / timeout / not-dash
#                             cw = 顺时针键(画面跟着顺时针转 90°),ccw = 逆时针键;不给方向 = 旧式「竖放 <-> 横放来回切」的键
# keys.sh run                 前台跑监听(start 就是在后台跑它)
#
# 读 /dev/input/event*:每个设备一个循环,设备一直开着,dd 一次读一个 input_event —— 32 位 ARM 上 16 字节:
# timeval 8 + type 2 + code 2 + value 4,小端。只认 EV_KEY(type 1)的按下(value 1),松开和连发不算。
# 普通模式下什么都不做(键归原生界面);mode.sh 进看板时 start、回普通时 stop。
#
# 转屏键存在 state/orient_keys(空格分隔,learn 写):「191:cw」顺时针、「104:ccw」逆时针、光写键码 = 来回切(旧式)。
# 一个方向只留一个键;设了带方向的键,旧式那种就清掉。最近一次按键记在 state/lastkey(「秒 设备 键码」)。
#
# 只许一套监听在响应(README §6.7):busybox 1.7.2 的 ash 停在 wait 里时收到 TERM 不执行 trap,只杀主进程
# 会把各设备的循环留成孤儿,里面还是旧代码 —— 12-22 真机上攒了四套,到头时旧的打英文、新的换中文图,
# 一次按键转两回。所以:① 每个循环读到事件先核对 state/keys.pid 是不是自己这套($$ 在子 shell 里也是主进程的),
# 不是就退,什么都不做;② stop / start 按命令行把所有「keys.sh run」都杀掉,不靠 trap。
# busybox 跑 dd / hexdump 只 fork 不 exec,命令行也是「sh keys.sh run」,stop 时一起杀掉(本机 dash 会 exec,dd 会留着)。
. /mnt/us/dash/common.sh

PIDF="$STATE/keys.pid"
ME="$DASH/keys.sh"

alive() {
    _p=$(cat "$PIDF" 2>/dev/null)
    [ -n "$_p" ] && kill -0 "$_p" 2>/dev/null
}

# 所有在跑的监听进程:主进程、各设备的循环、循环里 $(…) 的子 shell,命令行都是「sh keys.sh run」。
# 要求整条命令行正好是这样:ssh 进来的 sh -c '… keys.sh run …' 不算,不然会把执行这条命令的 shell 自己杀了
runners() {
    for _p in /proc/[0-9]*; do
        _p=${_p#/proc/}
        [ "$_p" = "$$" ] && continue
        case "$(tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null)" in
            "/bin/sh $ME run "|"sh $ME run ") echo "$_p" ;;
        esac
    done
}

on_key() {  # $1 设备 $2 键码
    echo "$(now_s) $1 $2" > "$STATE/lastkey"
    framework_running && return
    if [ -f "$STATE/learn" ]; then
        _d=$(cat "$STATE/learn")
        case "$_d" in
            cw|ccw)
                # 留下别的方向的键;同一个键码、同一个方向的旧键、旧式不带方向的都去掉
                _k=""
                for _t in $(cat "$STATE/orient_keys" 2>/dev/null); do
                    case "$_t" in *:*) ;; *) continue ;; esac
                    [ "${_t%%:*}" = "$2" ] && continue
                    [ "${_t#*:}" = "$_d" ] && continue
                    _k="$_k $_t"
                done
                echo $_k "$2:$_d" > "$STATE/orient_keys"
                ;;
            *) echo "$2" > "$STATE/orient_keys" ;;
        esac
        echo "$2" > "$STATE/learned"
        rm -f "$STATE/learn"
        log "learn key $2 ${_d:-toggle}"
        return
    fi
    _act=""
    for _t in $(cat "$STATE/orient_keys" 2>/dev/null); do
        case "$_t" in
            "$2") _act=toggle ;;
            "$2:cw") _act=cw ;;
            "$2:ccw") _act=ccw ;;
        esac
    done
    [ -n "$_act" ] || return
    # 每一下都算(间隔 1 秒的第二下以前被 2 秒去抖吞了)。刷屏时来的按键在内核里排队,
    # 这一下做完接着做下一下(见 read_dev)。
    # 还挂着到头提示的话,撤掉它的令牌:3 秒后不再换回,屏上该是什么由这一下决定
    rm -f "$STATE/edge_token"
    _r=$("$DASH/orient.sh" "$_act" 2>/dev/null)
    # 已经转到头(只有竖放和两个横放,没有倒过来的竖放):不转,说一声,不然像是按了没反应。
    # 插件推来了这个方向的提示图(横版底下盖一条提示)就整张换上去;没有(旧版插件)才退回 msg.sh ——
    # 它只会按帧缓冲方向打字,横拿着看是竖着的。3 秒后换回放后台:这 3 秒里按键照样马上处理
    case "$_r" in
        *" edge")
            _o=${_r%% *}
            echo "$3" > "$STATE/edge_token"
            if [ -s "$STATE/set/${_o}_edge.png" ]; then
                show_wait "$STATE/set/${_o}_edge.png"
                # 换回「现在的方向」那张:这 3 秒里 Selena 那边可能改了方向
                ( sleep 3; edge_mine "$3" && show_wait "$STATE/set/$(orientation).png" ) &
            else
                "$DASH/msg.sh" "Already turned - press the other key" >/dev/null 2>&1
                # --clear 是整屏重刷 current.png;期间转过向的话那行字已经没了,再刷只是白闪一次
                ( sleep 3; edge_mine "$3" && "$DASH/msg.sh" --clear >/dev/null 2>&1 ) &
            fi
            ;;
    esac
}

edge_mine() {  # $1 令牌。到头提示还是这一下挂上的(期间没再按过转屏键):撤令牌,回真
    [ "$(cat "$STATE/edge_token" 2>/dev/null)" = "$1" ] || return 1
    rm -f "$STATE/edge_token"
}

show_wait() {  # $1 图。show.sh 正忙(插件在推)时最多等 8 秒,同 orient.sh
    _n=0
    while [ "$("$DASH/show.sh" "$1" 2>/dev/null)" = busy ] && [ $_n -lt 8 ]; do
        _n=$((_n + 1))
        sleep 1
    done
}

mine() {  # 登记的还是这套($$ 在各循环的子 shell 里也是主进程的 pid)
    [ "$(cat "$PIDF" 2>/dev/null)" = "$$" ]
}

# 设备在 stdin 上,一直开着,dd 每次从这个 fd 读一个事件。不能每次 dd if=设备 开一次关一次:
# 处理一下按键(刷屏一两秒)时设备是关着的,这期间按的键内核不留,就没了;开着的话事件排在这个 fd 的队列里。
# 读满过至少一个事件再读不满(FIFO 的写端关了)回 0,一个都没读到回 1
read_dev() {  # $1 设备名(记 lastkey 用)
    _got=1
    while :; do
        E=$(dd bs=16 count=1 2>/dev/null | hexdump -v -e '16/1 "%02x"')
        # 登记的不是这套(stop 过、或者又起了一套):退出,这个事件也不管
        mine || exit 0
        [ ${#E} -eq 32 ] || return $_got
        _got=0
        [ "$(echo "$E" | cut -c17-20)" = 0100 ] || continue
        [ "$(echo "$E" | cut -c25-32)" = 01000000 ] || continue
        C=$(echo "$E" | cut -c21-24)
        # 小端:"1300" = 0x0013。事件自带的时间戳(前 16 个十六进制字)当到头提示的令牌。
        # stdin 换成 /dev/null:on_key 调的东西谁要是读了 stdin,吃掉的就是排队的按键
        on_key "$1" $(( 0x${C#??}${C%??} )) "$(echo "$E" | cut -c1-16)" </dev/null
    done
}

watch_dev() {
    while mine; do
        # 打不开(设备没了)或者一个事件都没读到:歇一秒再开,别空转
        read_dev "$1" < "$1" 2>/dev/null || sleep 1
    done
}

case "$1" in
    run)
        trap '' HUP
        # 前台直接跑 run 也得登记,不然各循环一核对就退了;start 起的这里写的是同一个数
        echo $$ > "$PIDF"
        for d in /dev/input/event*; do
            [ -e "$d" ] || continue
            watch_dev "$d" &
        done
        wait
        ;;
    start)
        if alive; then echo "running $(cat "$PIDF")"; exit 0; fi
        # 登记的那套不在了,但可能还有没登记的(上次 stop 漏下的、主进程被 -9 的)
        _k=$(runners)
        if [ -n "$_k" ]; then kill $_k 2>/dev/null; log "keys start: killed $(echo $_k | wc -w) stray"; fi
        # 用固定路径起,runners 才认得出来($0 可能是相对路径)
        "$ME" run </dev/null >/dev/null 2>&1 &
        echo $! > "$PIDF"
        log "keys start $!"
        echo "started $!"
        ;;
    stop)
        _p=$(cat "$PIDF" 2>/dev/null)
        # 先撤登记:就算下面漏杀了哪个,它下一次读到按键也会自己退
        rm -f "$PIDF"
        _k=$(runners)
        if [ -n "$_k" ]; then kill $_k 2>/dev/null; log "keys stop ${_p:-?} ($(echo $_k | wc -w) proc)"; fi
        echo stopped
        ;;
    status)
        if alive; then echo "running $(cat "$PIDF")"; else echo stopped; fi
        ;;
    learn)
        D=$3
        case "$D" in
            "") P="Press the key to use for rotation"; N="Rotation key" ;;
            cw) P="Press the key for clockwise rotation"; N="Clockwise key" ;;
            ccw) P="Press the key for counter-clockwise rotation"; N="Counter-clockwise key" ;;
            *) echo "usage: keys.sh learn [秒] [cw|ccw]"; exit 2 ;;
        esac
        if framework_running; then echo not-dash; exit 0; fi
        alive || "$0" start >/dev/null
        rm -f "$STATE/learned"
        printf '%s' "$D" > "$STATE/learn"
        "$DASH/msg.sh" "$P" >/dev/null 2>&1
        n=${2:-30}
        while [ "$n" -gt 0 ]; do
            if [ ! -f "$STATE/learn" ]; then
                K=$(cat "$STATE/learned" 2>/dev/null)
                "$DASH/msg.sh" "$N = $K" >/dev/null 2>&1
                sleep 2
                "$DASH/msg.sh" --clear >/dev/null 2>&1
                echo "learned $K${D:+ $D}"
                exit 0
            fi
            sleep 1
            n=$((n - 1))
        done
        rm -f "$STATE/learn"
        "$DASH/msg.sh" --clear >/dev/null 2>&1
        echo timeout
        ;;
    *)
        echo "usage: keys.sh start|stop|status|learn [秒] [cw|ccw]|run"; exit 2
        ;;
esac
