# 远程访问部署说明

目标：手机、平板或其他电脑通过 `https://kb.dreamtohaha.fun:8443` 登录后查看知识库、新增富文本笔记，同时不把 agent 直接暴露到公网。

链路：

```
其他设备
  └── HTTPS  kb.dreamtohaha.fun:8443
        └── VPS Caddy 127.0.0.1:8788
              └── SSH 反向隧道（Mac 主动建立）
                    └── Mac 127.0.0.1:8787 agent
```

> VPS 只运行 Caddy 和 SSH 服务，不安装本项目的 agent，也不保存知识库数据。
> agent、SQLite、原始 JSON 和 Markdown 全部留在 Mac 上；VPS 只做 TLS 终止和中转。
> 公网可以加载 Web UI 静态页；`/api/*`、`/ingest`、`/uploads/*` 都需要 Bearer Token 或密码会话。
> 登录后可以查看知识库、搜索内容，并从侧栏「新增内容」进入富文本收藏页。
>
> 本机 VPS 的 443 已被 xray Reality 占用（伪装 SNI 为 `www.sfgate.com`），
> 因此 kb 使用 Caddy 已在监听的 8443；如果 443 空闲，可去掉站点地址里的 `:8443`。

本次使用的信息：

- VPS：搬瓦工 `secure-idea-3`，公网 IP `65.49.209.151`，SSH 端口 `1024`，Ubuntu 22.04
- 域名：`dreamtohaha.fun`，DNS 托管在阿里云 `dns27/dns28.hichina.com`
- 计划子域名：`kb.dreamtohaha.fun`

## 1. DNS

在阿里云域名解析中新增：

| 记录类型 | 主机记录 | 解析线路 | 记录值 | TTL |
| --- | --- | --- | --- | --- |
| A | kb | 默认 | 65.49.209.151 | 600 |

验证：

```bash
dig +short kb.dreamtohaha.fun
```

## 2. 本机 agent 配置

编辑本机 `/Users/programs/x-knowledge/config.json`：

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "token": "用 openssl rand -hex 32 生成",
  "security": {
    "allowedIps": [],
    "trustProxy": true,
    "rateLimitPerMinute": 120
  },
  "auth": {
    "sessionDays": 30
  }
}
```

说明：

- `host` 保持 `127.0.0.1`，不要改成 `0.0.0.0`。
- `trustProxy: true` 表示只信任来自本机回环地址的 `X-Forwarded-For`，Caddy 通过隧道访问时正好满足。
- `allowedIps` 可填固定出口 IP 或 CIDR，例如 `["203.0.113.10/32"]`；留空表示只靠 Token 和密码。不要在不知道出口 IP 时随便填。
- Token 必须足够长；远程请求没有 Token 或密码会话会被拒绝。
- `auth.passwordHash` 不要手写，由本机设置页生成 scrypt 哈希后自动写入。

重启服务：

```bash
launchctl kickstart -k gui/$(id -u)/com.xknowledge.agent
```

## 3. VPS 安装 Caddy

SSH 登录 VPS：

```bash
ssh -p 1024 <user>@65.49.209.151
```

安装 Caddy（Ubuntu 22.04）：

```bash
sudo apt update
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

把 `agent/deploy/Caddyfile.example` 的内容放到 `/etc/caddy/sites/kb-dreamtohaha.conf`（主配置已经 `import /etc/caddy/sites/*.conf`），然后：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl restart caddy
sudo systemctl status caddy --no-pager
```

> 不要用 `systemctl reload caddy`：现有 Caddyfile 里是 `admin off`，reload 无法连接本地 admin API，会报 `connect: connection refused`。改配置后用 `restart`。

默认配置把完整 Web UI、`/capture`、`/api/*`、`/uploads/*`、`/ingest` 和 `/health` 都反代到本机 agent。页面静态资源可以公开加载，但除 `/health`、登录和会话状态外，数据和图片请求都需要 Bearer Token 或密码会话；`/api/settings/password` 仍只允许 Token 或本机直连。密码等同于访问整个知识库的凭证，请使用强密码。

Caddy 会自动申请 Let's Encrypt 证书。确保 VPS 安全组/防火墙放行 80 和 8443；SSH 端口 1024 只对你自己的来源 IP 开放更好。

## 4. Mac 建立 SSH 反向隧道

先配置免密登录（推荐 ed25519 key）：

```bash
ssh-keygen -t ed25519 -C x-knowledge-tunnel
ssh-copy-id -p 1024 <user>@65.49.209.151
ssh -p 1024 <user>@65.49.209.151 true
```

安装常驻隧道（launchd 会在断开后自动重连）：

```bash
cd /Users/programs/AI_Scripts/x-translate-plugin
agent/scripts/install-tunnel-launchd.sh <user>@65.49.209.151 --port 1024
```

默认把 VPS 的 `127.0.0.1:8788` 转发到本机 `127.0.0.1:8787`。Caddy 配置里反代的就是 `127.0.0.1:8788`。

检查：

```bash
ssh -p 1024 <user>@65.49.209.151 'curl -fsS http://127.0.0.1:8788/health'
```

返回 JSON 即隧道正常。

## 5. 验证 HTTPS、知识库和收藏页

```bash
curl -fsS https://kb.dreamtohaha.fun:8443/health
curl -fsS -H "Authorization: Bearer <token>" https://kb.dreamtohaha.fun:8443/api/status
```

第一条返回 agent 的 JSON；第二条在带有效 Token 时应返回知识库统计。未带凭证访问 `/api/status` 应返回 401。

在插件设置中把「Agent 接收地址」填为：

```
https://kb.dreamtohaha.fun:8443
```

Token 填同一个值。插件会调用 `POST https://kb.dreamtohaha.fun:8443/ingest`。

### 域名登录、查看和新增

1. 在本机打开 `http://127.0.0.1:8787/`，进入「设置 → 远程访问密码」，设置至少 8 位密码。
2. 手机或其他电脑打开 `https://kb.dreamtohaha.fun:8443`，输入密码登录。
3. 登录后默认进入「全部内容」，可以搜索、按分类筛选、打开条目详情（富文本正文和图片会一起显示）。
4. 侧栏「新增内容」进入 `/capture`：没有单独标题字段，正文使用富文本编辑器，支持加粗、斜体、小标题、列表、引用、链接和插图；保存后回到列表即可看到。
5. 收藏页右上角「查看知识库」返回主界面。图片上传到本机 `data/uploads/`，远程查看图片同样需要密码会话。
6. Token 仍然有效：登录框可以切换为 Token 登录；插件继续使用 Bearer Token。

密码只保存 scrypt 哈希到本机 `config.json`；会话保存在本机 SQLite 的 `sessions` 表，默认 30 天过期。修改或清除密码会立即注销所有密码会话。

### 远程访问速度

域名访问的请求路径是：浏览器 → VPS Caddy → SSH 反向隧道 → 本机 agent。延迟主要来自本机到 VPS 的网络往返（可用 `ping 65.49.209.151` 查看）和本机上行带宽。服务端已经做了这些优化：

- 首屏 `/api/bootstrap` 一次返回会话、状态、分类和第一页列表，避免 4 次串行往返；
- HTML/JS/CSS 在 agent 侧先 gzip 再进隧道，减少上行数据量；
- JS/CSS 使用内容版本号（`?v=...`）和长期缓存，重复打开不再下载；HTML 使用 ETag 重新验证；
- HTTP keep-alive 延长到 65 秒，尽量复用已建立的隧道连接。

如果仍然明显偏慢，优先检查本机到 VPS 的 RTT 和上行带宽。换一个离本机更近的 VPS，或改用 Cloudflare Tunnel / Tailscale 等隧道方案，通常比继续优化应用层更有效。

## 6. 安全建议

1. 只开放 80/8443（443 留给现有 xray）；SSH 端口限制来源 IP，或至少使用密钥登录并关闭密码登录。
2. 域名现在反代完整 Web UI；密码登录后拥有知识库的完整操作权限。请使用强密码，不需要远程访问时停止 SSH 隧道或 Caddy 站点。若只想远程查看和新增，后续可以再收紧 Caddy 路由。
3. Token 至少 32 字节随机值，定期轮换；远程访问密码至少 8 位，不要与常用密码重复。密码会话 Cookie 为 HttpOnly、SameSite=Lax，HTTPS 下自动加 Secure。
4. 如果使用固定出口 IP，同时配置 Caddy `remote_ip` 和 agent `security.allowedIps` 双层限制。
5. 不要关闭 agent 的 `rateLimitPerMinute`；登录接口额外限制为每 IP 15 分钟 10 次。远程入口建议保持 60–120。
6. 定期查看 `/var/log/caddy/kb-access.log` 和本机 `logs/launchd.err.log`。
7. 备份 `/Users/programs/x-knowledge/data` 和 `config.json`；Token、密码哈希不要提交到 Git。
