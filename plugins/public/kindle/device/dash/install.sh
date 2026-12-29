#!/bin/sh
# install.sh     把 pull.sh、batt.sh tick 加进 root 的 crontab（都是每分钟），并重启 crond（顺带清掉重复的 crond 进程）
# install.sh -u  从 crontab 移除
. /mnt/us/dash/common.sh
CRON=/etc/crontab/root
LINE="* * * * * /mnt/us/dash/pull.sh"
# 电池保护的每分钟检查（batt.sh：没开保护时什么都不做）
LINE2="* * * * * /mnt/us/dash/batt.sh tick"

chmod +x "$DASH"/*.sh 2>/dev/null
mntroot rw >/dev/null 2>&1 || { echo "mntroot rw failed"; exit 1; }
[ -f "$CRON.dash_bak" ] || cp "$CRON" "$CRON.dash_bak"
grep -v "/mnt/us/dash/" "$CRON" > /tmp/cron.new
if [ "$1" != "-u" ]; then
    echo "$LINE" >> /tmp/cron.new
    echo "$LINE2" >> /tmp/cron.new
fi
cat /tmp/cron.new > "$CRON"
rm -f /tmp/cron.new
sync
mntroot ro >/dev/null 2>&1
# /etc/init.d/cron restart 杀不掉已有的 crond（实测会越积越多），直接 killall 再起一个
killall crond >/dev/null 2>&1
sleep 1
/sbin/start-stop-daemon -q -x /usr/sbin/crond -S -- -c /etc/crontab/
sleep 1
log "install $1"
echo "crond: $(pidof crond)"
grep "/mnt/us/dash/" "$CRON" || echo "(dash cron removed)"
