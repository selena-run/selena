#!/bin/sh
# pull.sh   通道 B：由 cron 每分钟调用；按 INTERVAL_MIN / ACTIVE_HOURS 决定是否真的去拉
#   pull.sh --now   忽略间隔和时段，立刻拉一次
# 拉到的图交给 show.sh（md5 相同不刷屏）；连续失败超过 OFFLINE_AFTER_MIN 分钟在底行打 OFFLINE
. /mnt/us/dash/common.sh

[ -n "$PULL_URL" ] || exit 0
NOW=$(now_s)

if [ "$1" != "--now" ]; then
    # 看板模式之外不拉（普通 Kindle 模式下别去盖用户正在看的书）
    framework_running && exit 0
    # 时段：ACTIVE_HOURS="0830-2000"
    if [ -n "$ACTIVE_HOURS" ]; then
        HM=$(date +%H%M)
        FROM=${ACTIVE_HOURS%-*}; TO=${ACTIVE_HOURS#*-}
        [ "$HM" -ge "$FROM" ] && [ "$HM" -lt "$TO" ] || exit 0
    fi
    LAST=$(cat "$STATE/last_pull_try" 2>/dev/null || echo 0)
    [ $(( NOW - LAST )) -ge $(( INTERVAL_MIN * 60 - 10 )) ] || exit 0
fi

lock pull || exit 0
echo "$NOW" > "$STATE/last_pull_try"

# busybox 1.7 的 wget 没有超时选项：后台跑 + 看门狗
fetch() {  # fetch <url> <out>
    rm -f "$2"
    # Basic auth 只能写在 URL 里（http://user:pass@host/...）：这版 busybox 没编进 --header
    wget -q -O "$2" "$1" &
    WP=$!
    ( sleep "$FETCH_TIMEOUT"; kill "$WP" 2>/dev/null ) &
    DOG=$!
    wait "$WP"; R=$?
    kill "$DOG" 2>/dev/null
    [ $R -eq 0 ] && [ -s "$2" ]
}

# 可选：校时（TIME_URL 返回 busybox date 格式 MMDDhhmmYYYY.ss，Kindle 本地时间）
if [ -n "$TIME_URL" ] && fetch "$TIME_URL" "$STATE/time.txt"; then
    T=$(head -n 1 "$STATE/time.txt" | cut -c1-15)
    date "$T" >/dev/null 2>&1 && hwclock -w >/dev/null 2>&1
fi

TMP="$DASH/inbox/pull.png"
if fetch "$PULL_URL" "$TMP"; then
    now_s > "$STATE/last_pull_ok"
    now_hm > "$STATE/last_pull_ok_hm"
    rm -f "$STATE/last_pull_err"
    OUT=$("$DASH/show.sh" "$TMP")
    log "pull ok: $OUT"
else
    echo "fetch-failed $(now_hm)" > "$STATE/last_pull_err"
    log "pull failed"
    OK=$(cat "$STATE/last_pull_ok" 2>/dev/null || echo "$NOW")
    if [ $(( NOW - OK )) -ge $(( OFFLINE_AFTER_MIN * 60 )) ] && [ ! -f "$STATE/offline" ]; then
        "$DASH/msg.sh" "OFFLINE $(now_hm) - last ok $(cat "$STATE/last_pull_ok_hm" 2>/dev/null || echo never)" >/dev/null
        touch "$STATE/offline"
    fi
fi
