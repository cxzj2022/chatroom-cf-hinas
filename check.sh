#!/bin/bash
# 诊断 chatroom-cf HiNAS 版（出问题把这份输出贴回来）
cd "$(dirname "$0")"
echo "== 架构 / Node =="
uname -m; (command -v node && node -v) || echo "系统无 node"; [ -x "$PWD/node/bin/node" ] && echo "自带 node：$("$PWD/node/bin/node" -v)" || echo "无自带 node"
echo "== 进程 =="
[ -f server.pid ] && echo "PID 文件：$(cat server.pid)，存活：$(kill -0 "$(cat server.pid)" 2>/dev/null && echo 是 || echo 否)" || echo "无 PID 文件"
ps aux | grep "[s]erver.js" || echo "无 server.js 进程"
echo "== 配置 =="
PORT=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' config.json 2>/dev/null | grep -o '[0-9]*' || echo 8787)
echo "端口：$PORT，站点密码已设置：$(grep -q '"sitePassword":""' config.json 2>/dev/null && echo 否 || echo 是)"
echo "== 健康检查 =="
curl -s --max-time 5 "http://127.0.0.1:$PORT/health" || echo "health 不通"
echo ""
echo "== 数据 =="
ls -la data/ 2>/dev/null | head; echo "附件文件数：$(ls data/media 2>/dev/null | wc -l)"
[ -f data/chatroom.json ] && echo "状态文件：$(du -h data/chatroom.json | cut -f1)，房间数：$(grep -o '"passwordHash"' data/chatroom.json | wc -l)" || echo "无状态文件（还没建过房间）"
echo "== 最近日志 =="
tail -30 server.log 2>/dev/null || echo "无 server.log"
