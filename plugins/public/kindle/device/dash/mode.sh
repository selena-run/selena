#!/bin/sh
# mode.sh dash     看板模式：关屏保，停掉原生 UI（framework/cvm），起按键监听，重新显示当前方向那张图
# mode.sh normal   普通 Kindle：恢复屏保、停按键监听、启动 framework（约 60~75 秒才出主页）
# mode.sh          打印当前模式
# 不持久化：重启 Kindle 后一定回到普通模式（安全出口：按住电源键约 15 秒重启）
. /mnt/us/dash/common.sh

case "$1" in
    dash)
        lipc-set-prop com.lab126.powerd preventScreenSaver 1 >/dev/null 2>&1
        if framework_running; then
            /etc/init.d/framework stop >/dev/null 2>&1
            sleep 2
        fi
        echo dash > "$STATE/mode"
        log "mode dash"
        "$DASH/keys.sh" start >/dev/null 2>&1
        # 重画:优先当前方向那张(普通模式下改过方向的话 current.png 还是旧方向的)
        IMG="$STATE/set/$(orientation).png"
        [ -s "$IMG" ] || IMG="$STATE/current.png"
        if [ -s "$IMG" ]; then
            "$DASH/show.sh" -f "$IMG" >/dev/null
        fi
        echo "dash"
        ;;
    normal)
        lipc-set-prop com.lab126.powerd preventScreenSaver 0 >/dev/null 2>&1
        echo normal > "$STATE/mode"
        log "mode normal"
        # 断开页的事到此为止;再切回看板时电脑还断着的话,link.sh 会重新换上
        rm -f "$STATE/away"
        "$DASH/keys.sh" stop >/dev/null 2>&1
        if ! framework_running; then
            eips -c >/dev/null 2>&1
            /etc/init.d/framework start >/dev/null 2>&1 &
        fi
        echo "normal"
        ;;
    ""|status)
        if framework_running; then echo "normal"; else echo "dash"; fi
        ;;
    *)
        echo "usage: mode.sh dash|normal|status"; exit 2;;
esac
