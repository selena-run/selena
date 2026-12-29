#!/bin/sh
# batt.sh set on <下限> <上限>   电池保护:电量到上限就停充,降到下限再充(README §6.8)
# batt.sh set off                关掉;要是正停着充,马上恢复充电
# batt.sh ensure on <下限> <上限>|off   配置跟这个不一样才 set,一样就只 tick(插件每次照看都调,不刷日志)
# batt.sh tick                   检查一次、该停就停该充就充。cron 每分钟调一次(install.sh 装),插件照看时也顺手调
# batt.sh status                 一行:guard on 40 80|off  charge on|off|none  cap <电量>|-  hold <停充起始秒>|-  cron 1|0
#
# 开关是 fsl-usb2-udc 的 charger_state(2026-12-22 在 K3 上实测):
#   写 0  → 停充,充电电流归零,系统改吃电池(看板模式约 100mA);USB 网络不受影响
#   写 1  → 恢复充电,读回来是 10(不是原来的 100);写 100 / 500 回不去,只有 1 管用
#   插拔 USB 以后驱动会不会把它重设回 100 没实测;tick 两种情况都兜住(见下)
# 原生的 powerd 不知道这回事:停充时它的 isCharging 仍是 1,所以 status.sh 以 charger_state 为准。
#
# 只动自己停掉的:state/batt_hold 在 = 「是我停的,等降到下限再充」(内容是停的时刻)。
# 保护关着、或者 hold 不在,就不碰 charger_state(别人手动写的 0 也不管)。
# 拔了线(connected 不是 1)不写,hold 留着,插回来下一分钟接着管。
. /mnt/us/dash/common.sh

UDC=/sys/devices/platform/fsl-usb2-udc
CAPF=/sys/devices/system/luigi_battery/luigi_battery0/battery_capacity
CONF=$STATE/batt
HOLD=$STATE/batt_hold
CRON=/etc/crontab/root
CRON_LINE="* * * * * /mnt/us/dash/batt.sh tick"
# 不管阈值设成多少,低到这儿一定恢复充电
FLOOR=15

cs() { cat "$UDC/charger_state" 2>/dev/null; }

cap() {
    _c=$(cat "$CAPF" 2>/dev/null | tr -d '% ')
    case "$_c" in ''|*[!0-9]*) _c=$(lipc-get-prop com.lab126.powerd battLevel 2>/dev/null) ;; esac
    case "$_c" in ''|*[!0-9]*) echo "" ;; *) echo "$_c" ;; esac
}

plugged() { [ "$(cat "$UDC/connected" 2>/dev/null)" = 1 ]; }

charge_off() {
    printf 0 > "$UDC/charger_state" 2>/dev/null
    [ "$(cs)" = 0 ]
}

# 写 1(写 100 不管用,见上);读回来不是 0 才算数
charge_on() {
    printf 1 > "$UDC/charger_state" 2>/dev/null
    _v=$(cs)
    [ -n "$_v" ] && [ "$_v" != 0 ]
}

cron_ok() { grep -qF "$CRON_LINE" "$CRON" 2>/dev/null; }

tick() {
    [ -e "$UDC/charger_state" ] || return 0
    lock batt || return 0
    set -- $(cat "$CONF" 2>/dev/null)
    C=$(cap)
    S=$(cs)
    LO=$2; HI=$3
    case "$LO$HI" in ''|*[!0-9]*) [ "$1" = on ] && log "bad config: $*"; set -- off ;; esac
    if [ "$1" = on ] && [ -n "$C" ]; then
        if [ -f "$HOLD" ]; then
            if [ "$C" -le "$LO" ] || [ "$C" -le "$FLOOR" ]; then
                # 降到下限了。已经在充(插拔过,驱动重设成了 100)就不再写,省得把 100 写成 10
                if [ -n "$S" ] && [ "$S" != 0 ]; then rm -f "$HOLD"; log "charging already on at $C% (cs $S)"
                elif ! plugged; then :
                elif charge_on; then rm -f "$HOLD"; log "charge on at $C% (lo $LO)"
                else log "charge on failed at $C% (cs $(cs))"; fi
            elif [ "$S" != 0 ] && plugged; then
                # 停着充的时候被人(驱动 / 插拔 / 手动)打开了:还没降到下限,再停
                charge_off && log "charge off again at $C% (cs was $S)"
            fi
        elif [ "$C" -ge "$HI" ] && [ "$S" != 0 ] && plugged; then
            if charge_off; then now_s > "$HOLD"; log "charge off at $C% (hi $HI)"
            else log "charge off failed at $C% (cs $(cs))"; fi
        fi
    elif [ -f "$HOLD" ]; then
        # 保护关了(或配置没了),之前是我停的:恢复
        if [ "$S" = 0 ] && plugged; then
            if charge_on; then rm -f "$HOLD"; log "charge on (guard off)"; else log "charge on failed (guard off)"; fi
        elif [ "$S" != 0 ]; then
            rm -f "$HOLD"
        fi
    fi
}

case "$1" in
    set)
        case "$2" in
            on)
                case "$3$4" in ''|*[!0-9]*) echo "usage: batt.sh set on <下限> <上限>"; exit 2 ;; esac
                if [ "$3" -lt 20 ] || [ "$4" -gt 100 ] || [ $(( $4 - $3 )) -lt 5 ]; then
                    echo "bad range: 下限 >= 20,上限 <= 100,上限比下限至少高 5"; exit 2
                fi
                [ -e "$UDC/charger_state" ] || { echo unsupported; exit 3; }
                echo "on $3 $4" > "$CONF"
                # 每分钟的检查靠 cron:没装就装上(install.sh 会顺手把 pull.sh 那行也写上,它没配 PULL_URL 时什么都不做)
                cron_ok || "$DASH/install.sh" >/dev/null 2>&1
                ;;
            off) echo off > "$CONF" ;;
            *) echo "usage: batt.sh set on <下限> <上限>|off"; exit 2 ;;
        esac
        log "set $2 $3 $4"
        tick
        "$0" status
        ;;
    ensure)
        W="$2"; [ "$2" = on ] && W="on $3 $4"
        if [ "$(cat "$CONF" 2>/dev/null)" = "$W" ]; then tick; else "$0" set "$2" "$3" "$4" >/dev/null; fi
        ;;
    tick) tick ;;
    status)
        set -- $(cat "$CONF" 2>/dev/null)
        [ "$1" = on ] && G="on $2 $3" || G=off
        S=$(cs)
        case "$S" in '') CH=none ;; 0) CH=off ;; *) CH=on ;; esac
        H=$(cat "$HOLD" 2>/dev/null)
        cron_ok && CR=1 || CR=0
        C=$(cap)
        # 每项都不留空:status.sh 按位置拆
        echo "guard $G charge $CH cap ${C:--} hold ${H:--} cron $CR"
        ;;
    *) echo "usage: batt.sh set on <下限> <上限>|set off|tick|status"; exit 2 ;;
esac
