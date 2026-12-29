#!/bin/sh
# msg.sh "<ASCII 文本>" [row]   在屏幕最底行（或指定行）用 eips 文本模式打一行字，不整屏刷新
#   只支持 ASCII；一行最多约 50 个字符；row 默认 39（最底行，0 起算）
#   msg.sh --clear               重新显示 current.png（清掉文字）
. /mnt/us/dash/common.sh

if [ "$1" = "--clear" ]; then
    exec "$DASH/show.sh" -f "$STATE/current.png"
fi
TEXT="$1"
ROW="${2:-39}"
[ -n "$TEXT" ] || { echo "usage: msg.sh \"text\" [row]"; exit 2; }
# 补空格到整行宽，盖住底下的内容
LINE=$(printf "%-50.50s" " $TEXT")
eips 0 "$ROW" "$LINE" >/dev/null 2>&1
log "msg row=$ROW: $TEXT"
echo "ok"
