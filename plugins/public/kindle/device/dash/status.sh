#!/bin/sh
# status.sh   输出一行 JSON 设备状态
. /mnt/us/dash/common.sh

num() { v=$(cat "$1" 2>/dev/null); [ -n "$v" ] && echo "$v" || echo null; }
str() { v=$(cat "$1" 2>/dev/null); [ -n "$v" ] && echo "\"$v\"" || echo null; }

BATT=$(lipc-get-prop com.lab126.powerd battLevel 2>/dev/null); [ -n "$BATT" ] || BATT=null
CHG=$(lipc-get-prop com.lab126.powerd isCharging 2>/dev/null)
[ "$CHG" = "1" ] && CHG=true || CHG=false
# 电池保护(batt.sh,README §3.5):停充时 powerd 的 isCharging 仍报 1,以 charger_state 为准
BG=null; BCH=null; BH=null; BCR=null
if [ -x "$DASH/batt.sh" ]; then
    set -- $("$DASH/batt.sh" status 2>/dev/null)
    # guard on 40 80 charge off cap 62 hold 1766400000 cron 1  /  guard off charge on cap 100 hold - cron 1
    if [ "$1" = guard ]; then
        if [ "$2" = on ]; then BG="\"on $3 $4\""; shift 2; else BG='"off"'; fi
        shift 2
        case "$2" in on) BCH=true ;; off) BCH=false; CHG=false ;; esac
        case "$6" in ''|*[!0-9]*) ;; *) BH=$6 ;; esac
        [ "$8" = 1 ] && BCR=true || BCR=false
    fi
fi
WIFI=$(lipc-get-prop com.lab126.wifid cmState 2>/dev/null); [ -n "$WIFI" ] || WIFI=unknown
if framework_running; then MODE=normal; else MODE=dash; fi
[ -f "$STATE/offline" ] && OFF=true || OFF=false
if ifconfig usb0 2>/dev/null | grep -q "inet addr"; then USB=true; else USB=false; fi
[ -n "$PULL_URL" ] && PULL=true || PULL=false
if "$DASH/keys.sh" status 2>/dev/null | grep -q '^running'; then KEYS=true; else KEYS=false; fi
# 断线换页(link.sh):在不在看着、屏上现在是不是断开页
if [ -x "$DASH/link.sh" ]; then
    if "$DASH/link.sh" status 2>/dev/null | grep -q '^running'; then LINK=true; else LINK=false; fi
else
    LINK=null
fi
is_away && AWAY=true || AWAY=false
# 离线包(scene.sh):版本 / 空 = 还没有 / bad = 有,但这台显示不了
SCENE=null
if [ -x "$DASH/scene.sh" ]; then
    if scene_usable; then SCENE="\"$(cat "$STATE/scene/pack.md5")\""
    elif [ -s "$STATE/scene/pack.md5" ]; then SCENE='"bad"'
    else SCENE='""'
    fi
fi

printf '{"time":"%s","epoch":%s,"battery":%s,"charging":%s,"mode":"%s","wifi":"%s","usbnet":%s,' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$(now_s)" "$BATT" "$CHG" "$MODE" "$WIFI" "$USB"
printf '"orientation":"%s","keys":%s,"orient_keys":%s,' "$(orientation)" "$KEYS" "$(str "$STATE/orient_keys")"
printf '"batt_guard":%s,"charge_enabled":%s,"batt_hold":%s,"batt_cron":%s,' "$BG" "$BCH" "$BH" "$BCR"
printf '"link_guard":%s,"away":%s,"scene":%s,' "$LINK" "$AWAY" "$SCENE"
printf '"last_show":%s,"last_md5":%s,"pull_enabled":%s,"last_pull_ok":%s,"last_pull_err":%s,"offline":%s}\n' \
    "$(num "$STATE/last_show")" "$(str "$STATE/last.md5")" "$PULL" \
    "$(num "$STATE/last_pull_ok")" "$(str "$STATE/last_pull_err")" "$OFF"
