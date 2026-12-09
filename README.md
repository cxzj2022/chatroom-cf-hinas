# chatroom-cf HiNAS 版部署包（离线安装）

## 结论

- 项目：KJGX66F/chatroom-cf（上游版本 52f34b7，2026-12-03；35 star、无 License）
- HiNAS 版：把 Cloudflare Worker + Durable Object 版直译成 Node.js，**协议与前端完全一致**，前端 `public/` 原样复用，只打了 4 处小补丁（见下）。
- 服务端：Node http + `ws`，默认端口 **8787**，数据存在本机 `./data`（房间+历史 `chatroom.json`，附件 `data/media/<消息id>.txt`），不连 GitHub、不绑卡、不用 R2。
- 附件上限：每房历史附件约 30MB、全部房间约 200MB（与上游一致）；HiNAS 本地无 2MB 单行限制，附件改为整文件存。
- 部署形态：局域网 HTTP 明文服务；**外网用必须走 Tailscale 或反向代理加 HTTPS**，不要直接把 8787 端口转发到公网。

## 包里有什么

| 文件 | 说明 |
|---|---|
| `server.js` | HiNAS 版服务端（Node 直译上游 `src/worker.js`，950 行 → Node 版） |
| `public/` | 前端原样复用（`index.html` 等 6 个文件，仅 4 处补丁，见下） |
| `node_modules/ws` | 唯一依赖 `ws` 8.23.1，已打进包里，HiNAS 上不用 `npm install` |
| `node-v22.21.0-linux-armv7l.tar.xz` | Node 22.21.0 armv7l 官方包（26MB，SHA256 `800d8799…f402f0`）；HiNAS 上已有 Node 18+ 时不会用它 |
| `config.json` | 配置模板（端口 8787，站点密码空；安装时会让你重设） |
| `install.sh` / `start.sh` / `stop.sh` / `check.sh` | 一键安装 / 启动 / 停止 / 诊断 |
| `test.js` / `test-restart.js` | 本地验证脚本（见“已实测”） |

## 在 HiNAS 上怎么装

```bash
# 1. 传文件：把本包所有文件传到 HiNAS 同一个目录，例如 /home/ubuntu/chatroom-cf/
#    （和 SyncClipboard 一样，HiNAS 连不上 GitHub，所以成品包一次给齐）
# 2. 进目录，跑安装（会问一次站点密码，只写进本机 config.json）
cd /home/ubuntu/chatroom-cf
bash install.sh
# 3. 等它自动验证通过：/health 返回 ok，才算装好
```

装好后局域网地址一般是 `http://192.168.0.121:8787`（以安装成功时打印的为准）。
浏览器打开 → 输站点密码 → 建房间就能聊；和 Cloudflare 版用法一样（多房间、投票、语音、文件、链接预览、每房 50 条历史）。

```bash
./start.sh   # 启动
./stop.sh    # 停止
./check.sh   # 诊断（出问题把它的输出贴回来）
```

**装之前先确认一件事**：HiNAS 上现在有没有 Node，版本是多少，在终端跑 `node -v` 告诉我。
没有也没关系——包里自带了 Node 22.21.0 armv7l 官方包，`install.sh` 会自动解压用它；有 Node 18+ 就直接用系统的。

## 转码改了什么（只换外壳，业务逻辑照搬）

| 上游（Cloudflare） | HiNAS 版（Node） |
|---|---|
| Worker 入口 + `ASSETS` 静态托管 | Node `http` 服务 + 静态文件 |
| `WebSocketPair` + 休眠接口 | `ws` 包（唯一新增依赖） |
| Durable Object 存储 + SQLite 分块 | 本地 JSON 文件 + 附件文件 |
| 每小时 `alarm` 清理空房 | `setInterval` 每小时扫一次 |
| `SITE_PASSWORD` 环境变量 | `config.json` 的 `sitePassword`（或环境变量 `SITE_PASSWORD`，安装时现设） |
| `crypto.subtle` | `node:crypto`（SHA-256 / HMAC-SHA-256 算法不变，邀请/媒体令牌算法与上游一致） |

限额、裁剪规则（每房 50 条、附件预算、慢速模式、5 分钟编辑窗口、空房 7 天清理）全部与上游相同。

## 顺手修掉的 2 个安全问题（之前对比时发现的）

1. **房间密码不再明文存储**：上游把 `passwordPlain` 明文存进 Durable Object，房主界面能直接看到。HiNAS 版只存 SHA-256 哈希，`welcome` / 改密码 / 站长重置均不再回显密码。代价：房主进设置页看不到当前密码（输入框为空，改密码直接输新的）；忘密码仍可用站长重置（需站点密码登录）。
   前端配合：改密码后用**刚输入的密码**重算加密房间密钥（原来靠服务端回显），功能不受影响。
2. **管理员不再只认昵称**：上游 `isAdmin` 只看昵称在不在 `admins` 列表，任何人冒用管理员昵称进房就能删消息、踢人、置顶。HiNAS 版设管理员时发一个随机 `adminToken`（只发给本人浏览器保存），进房凭令牌认定；冒用昵称、无令牌 = 普通成员，删消息/踢人等操作会被服务端拦下。
   附带：编辑消息改按浏览器稳定标识 `clientId` 认作者（不再只比昵称），重启后仍可编辑自己发的消息；`uid` 不外泄给前端。

## 已实测 / 未实测（说清楚）

- 已实测（本机 Node 24，同一套 `server.js` + 同一套前端）：
  - `test.js` **30/30 通过**：建房/密码校验、消息/图片/文件、投票、置顶、`/media` 凭 token 取（错 token 404）、大图懒加载 + `fetchData`、`/health`、首页。
  - 安全修复验证通过：冒用昵称改不了别人的消息、冒用管理员昵称删不了消息、无令牌进房不是管理员；状态文件里搜不到明文房间密码、无 `passwordPlain` 字段。
  - `test-restart.js` **4/4 通过**：重启后新密码可进房、历史还在（4 条）、凭 `clientId` 可编辑重启前发的消息。
- 未实测：armv7l 真机上的 Node 启动。原因：本机是 x86_64，Arm32 的 Node 二进制在本机跑不了（会报 Exec format error，这是预期的）。Node 包是 nodejs.org 官方 22.21.0 的 linux-armv7l 包；`ws` 是纯 JS 无原生编译，架构上没问题；但 HiNAS 的 glibc 版本、内存情况以现场 `install.sh` 的输出为准。
- 复跑验证：`PORT=18787 DATA_DIR=./test-data node server.js` 起服务后跑 `node test.js`，再重启跑 `node test-restart.js`。

## 和 NodeCrypt 的关系（结论不变）

之前对比的结论不变：**不值得用 chatroom-cf 替换 yy.ccc158.ggff.net 上的 NodeCrypt**（NodeCrypt 始终端到端加密、无历史存储；chatroom-cf 只有勾选的加密房才加密文字，图片/文件/语音/投票不加密，且服务端存 50 条历史）。
这个 HiNAS 版是**另开一个本地聊天室**：数据全在家里、不经过 Cloudflare，适合局域网内用；想对外网开放时务必加 HTTPS 和站点密码。
