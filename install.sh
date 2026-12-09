#!/bin/bash
# chatroom-cf HiNAS 版一键安装（在 HiNAS 上、传好文件的目录里跑，全程不连 GitHub）
# 用法：把本包所有文件传到 HiNAS 同一个目录，例如 /home/ubuntu/chatroom-cf/，然后：
#   cd /home/ubuntu/chatroom-cf && bash install.sh
set -e
cd "$(dirname "$0")"
echo "== 1/5 环境检查 =="
echo "架构：$(uname -m)，内核：$(uname -r)"
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_VER=$(node -v | sed 's/v//;s/\..*//')
  echo "系统已有 Node：$(node -v)"
  if [ "$NODE_VER" -ge 18 ]; then NODE_BIN="node"; echo "系统 Node 可用（>=18），直接用它"; fi
fi
if [ -z "$NODE_BIN" ]; then
  if [ -f "node-v22.21.0-linux-armv7l.tar.xz" ]; then
    echo "系统无可用 Node，解压包里自带的 Node 22.21.0 armv7l 官方包…"
    tar -xf node-v22.21.0-linux-armv7l.tar.xz
    mv node-v22.21.0-linux-armv7l node
    NODE_BIN="$PWD/node/bin/node"
    "$NODE_BIN" -v
  else
    echo "❌ 没找到可用的 Node，也没有自带的 Node 包。"
    echo "请先在 HiNAS 上装 Node 18+（armv7l 官方包），或把 node-v22.21.0-linux-armv7l.tar.xz 放到本目录再跑。"
    exit 1
  fi
fi

echo "== 2/5 站点密码 =="
echo "站点密码是进聊天室前的大门密码（所有人共用一个，相当于 NodeCrypt 的 ACCESS_PASSWORD）。"
echo "留空 = 谁都能进（不建议对外网开放时留空）；只写进本机 config.json，不发到任何地方。"
read -s -p "请输入站点密码（留空=不设，直接回车）：" SITE_PW || true
echo ""
PORT=8787
if [ -f config.json ]; then
  PORT=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' config.json | grep -o '[0-9]*' || echo 8787)
fi
cat > config.json <<EOF
{"dataDir":"./data","port":$PORT,"sitePassword":"$(printf '%s' "$SITE_PW" | sed 's/\\/\\\\/g; s/"/\\"/g')"}
EOF
echo "已写入 config.json（端口 $PORT，站点密码已设置：$([ -n "$SITE_PW" ] && echo 是 || echo 否)）"

echo "== 3/5 数据目录 =="
mkdir -p data/media
echo "数据在 ./data：房间+历史 chatroom.json，附件 data/media/<消息id>.txt"

echo "== 4/5 启动 =="
bash stop.sh >/dev/null 2>&1 || true
nohup "$NODE_BIN" server.js > server.log 2>&1 &
echo $! > server.pid
sleep 2
if ! kill -0 "$(cat server.pid)" 2>/dev/null; then echo "❌ 启动失败，看 server.log："; tail -20 server.log; exit 1; fi

echo "== 5/5 验证 =="
if curl -s --max-time 5 "http://127.0.0.1:$PORT/health" | grep -q ok; then
  echo "✅ /health 返回 ok"
else
  echo "❌ /health 没通，看 server.log："; tail -20 server.log; exit 1
fi
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo ""
echo "✅ 装好了！局域网地址：http://${IP:-192.168.x.x}:$PORT"
echo "   浏览器打开上面地址 → 输站点密码 → 建房间就能聊。"
echo "   日常管理：./start.sh 启动，./stop.sh 停止，./check.sh 诊断（出问题把 check.sh 输出贴回来）"
echo "   注意：默认 HTTP 明文，只在局域网用；要外网用请走 Tailscale 或反向代理加 HTTPS，不要直接把 $PORT 端口转发到公网。"
