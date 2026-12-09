#!/bin/bash
# 启动 chatroom-cf HiNAS 版
cd "$(dirname "$0")"
if [ -f server.pid ] && kill -0 "$(cat server.pid)" 2>/dev/null; then echo "已在运行（PID $(cat server.pid)）"; exit 0; fi
NODE_BIN="node"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//;s/\..*//')" -lt 18 ]; then
  [ -x "$PWD/node/bin/node" ] && NODE_BIN="$PWD/node/bin/node" || { echo "❌ 找不到 Node 18+，先跑 bash install.sh"; exit 1; }
fi
nohup "$NODE_BIN" server.js > server.log 2>&1 &
echo $! > server.pid
sleep 2
PORT=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' config.json 2>/dev/null | grep -o '[0-9]*' || echo 8787)
if curl -s --max-time 5 "http://127.0.0.1:$PORT/health" | grep -q ok; then
  echo "✅ 已启动，http://$(hostname -I 2>/dev/null | awk '{print $1}'):$PORT"
else
  echo "❌ 启动失败，看 server.log"; tail -20 server.log
fi
