#!/bin/sh
# link.sh ensure on    看着 USB 那头的电脑:断开了就换成离线页(README §7.7);离线页、锁屏页挂着时每 5 分钟换一次钟点。
#                      已经在跑就什么都不做
# link.sh ensure off   不看了
# link.sh stop         同 ensure off
# link.sh status       running <pid> | stopped
# link.sh run          前台跑(ensure on 就是在后台跑它)
#
# 为什么要 Kindle 自己看:先拔线再锁屏的话,Mac 发来锁屏页时线已经断了,墨水屏不耗电也留着图,
# 待办和日程就一直露着。
#
# 判据:每 2 秒往电脑发一个 ping,看 usb0 的收发计数。包要那头的 USB 主机来取才发得出去,线一断两个计数就都不动了。
# 看的是计数,不是 ping 有没有回:电脑的防火墙不理 ping 也不影响。
# 不能看 carrier:Kindle 接在带电的 Hub 上、只拔电脑那头时,它有时变 0、有时一直是 1
# (2026-12-25 断了 96 分钟没换页);fsl-usb2-udc/connected 则一直是 1(Hub 还在供电)。
# 线没动也会断一两秒再回来(2026-12-24 录到过),所以连着 3 次(每次隔 2 秒)都不动才换。
#
# 换上去以后由 Mac 换回来(present.sh 撤 state/away),线插回来这边自己不换:它不知道电脑是不是锁着。
. /mnt/us/dash/common.sh

PIDF="$STATE/link.pid"
ME="$DASH/link.sh"
NET=/sys/class/net/usb0
PEER=192.168.2.1
TIMES=3
EVERY=2
# 离线页 / 锁屏页到没到下一个 5 分钟,隔几圈看一次
SCENE_EVERY=5

# pid 文件在 /mnt/us 上,重启后还在,号可能已经是别的进程的:要核对命令行
alive() {
    _p=$(cat "$PIDF" 2>/dev/null)
    [ -n "$_p" ] || return 1
    case "$(tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null)" in *"$ME run "*) return 0 ;; esac
    return 1
}

# 这会儿断了也不用换页:那就不发 ping、不数
idle() {
    is_away && return 0
    # 屏上已经是锁屏页(没有待办和日程)就不换:Mac 睡着后会隔一阵醒一下,换了的话一晚上来回刷
    [ -f "$STATE/private" ] && return 0
    # 普通模式:人可能在看书
    framework_running
}

# 换钟点:跨零点时日期、天气、角色也跟着换。换失败(正忙)的话 scene.slot 没变,下次再来
scene_tick() {
    [ -n "$(scene_kind)" ] && scene_usable || return
    # 普通模式:人可能在看书
    framework_running && return
    [ "$(scene_slot)" = "$(cat "$STATE/scene.slot" 2>/dev/null)" ] && return
    QUIET=1 "$DASH/show.sh" >/dev/null 2>&1
}

go_away() {
    _i="$DASH/away/$(orientation).png"
    [ -s "$_i" ] || return
    : > "$STATE/away"
    case "$("$DASH/show.sh" "$_i" 2>/dev/null)" in
        shown*|unchanged*) log "away (carrier $(cat "$NET/carrier" 2>/dev/null))"; return 0 ;;
        # 正忙(推到一半断了)/ 出错:撤掉,下一次再来
        *) rm -f "$STATE/away"; return 1 ;;
    esac
}

case "$1" in
    run)
        trap '' HUP
        echo $$ > "$PIDF"
        n=0
        s=0
        LAST=
        while :; do
            # 登记的不是这个(停了、或者又起了一个):退
            P=; read P < "$PIDF" 2>/dev/null
            [ "$P" = "$$" ] || exit 0
            s=$((s + 1))
            [ $s -ge $SCENE_EVERY ] && { s=0; scene_tick; }
            if idle; then
                n=0
                LAST=
                sleep $EVERY
                continue
            fi
            # 读不到(网卡没了)也算断
            T=; read T < "$NET/statistics/tx_packets" 2>/dev/null
            R=; read R < "$NET/statistics/rx_packets" 2>/dev/null
            if [ -n "$T" ] && [ "$T $R" != "$LAST" ]; then
                n=0
                LAST="$T $R"
            else
                n=$((n + 1))
                # 换上了就从头数:下一圈之前看板可能已经推回来了,接着数会马上又换一次
                [ $n -ge $TIMES ] && go_away && n=0
            fi
            ping -c 1 -q $PEER >/dev/null 2>&1 &
            PING=$!
            sleep $EVERY
            # 没人回的话 ping 自己要等 10 秒才退:别攒着
            kill $PING 2>/dev/null
            wait $PING 2>/dev/null
        done 2>/dev/null
        ;;
    ensure)
        case "$2" in
            on)
                alive && exit 0
                "$ME" run </dev/null >/dev/null 2>&1 &
                echo $! > "$PIDF"
                log "start $!"
                ;;
            off) exec "$ME" stop ;;
            *) echo "usage: link.sh ensure on|off"; exit 2 ;;
        esac
        ;;
    stop)
        if alive; then
            _p=$(cat "$PIDF")
            rm -f "$PIDF"
            kill "$_p" 2>/dev/null
            log "stop $_p"
        else
            rm -f "$PIDF"
        fi
        ;;
    status)
        if alive; then echo "running $(cat "$PIDF")"; else echo stopped; fi
        ;;
    *) echo "usage: link.sh ensure on|off | stop | status | run"; exit 2 ;;
esac
