#!/bin/bash
# 停止 chatroom-cf HiNAS 版
cd "$(dirname "$0")"
if [ -f server.pid ]; then
  kill "$(cat server.pid)" 2>/dev/null && echo "已停止（PID $(cat server.pid)）" || echo "进程已不在"
  rm -f server.pid
else
  pkill -f "node server.js" 2>/dev/null && echo "已停止" || echo "没有在运行的进程"
fi
