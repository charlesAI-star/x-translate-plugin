# X 翻译 — 在 X 上翻译、摘录，把内容交给你的 Agent

一个只作用于 **X（Twitter）** 的 Chrome 扩展。

这个项目最初只是一个推文翻译器，现在覆盖的是一条更完整的工作流：**看懂 → 复制 → 交给 Agent**。它可以把外语推文翻译成你的语言，把推文/文章复制成干净文本，也可以把值得留下的内容发送给本地或远程的知识库 Agent，或者点「记个想法」交给想法教练。

当前版本：**0.5.1**。

> 插件只负责浏览器端的读取、翻译和投递。知识库存储、分类分析、想法追问、定时整理都由你自己的 Agent 完成；本仓库不包含 Agent 实现。

如果你只是想要一个成熟的通用翻译工具，可以直接使用 [Kiss Translator](https://github.com/fishjar/kiss-translator) 或 [沉浸式翻译](https://immersivetranslate.com/)。本项目是为「只处理 X、默认零配置、代码可审计」做的一个精简实现。

---

## 它现在负责什么

| 动作 | 入口 | 结果 |
| --- | --- | --- |
| **看懂** | 自动翻译 / 手动「翻译」 | 原文下方显示双语对照 |
| **复制** | 推文「复制」/ 文章「复制全文」 | 干净原文写入剪贴板，不发送网络请求 |
| **存知识库** | 推文「存知识库」/ 文章「存全文」 | 结构化 JSON 发到 Agent，同时复制到剪贴板 |
| **记个想法** | 推文/文章「记个想法」 | `target: "idea"` 发到想法教练，不写剪贴板 |

边界很重要：

- 扩展只读取当前 X 页面里你点到的推文/文章，**不会自动采集时间线、收藏或私信**。
- 扩展不保存知识库，也不判断内容该不该入库；这些是 Agent 的职责。
- 「存知识库」和「记个想法」是两个独立动作；可以在保留知识库入口的同时单独隐藏「记个想法」。
- 作者配套的个人助理在独立私有仓库 `charlesAI-star/personal-assistant` 维护；本扩展不依赖它，你可以接任何实现。

---

## 功能一览

### 阅读与翻译

- **只作用于 X**：仅在 `x.com`、`twitter.com`、`mobile.twitter.com` 注入，不碰其他网站。
- **自动翻译**：时间线滚动到外语推文时按需翻译；译文显示在原文下方，保留原文。
- **手动模式**：关闭自动翻译后，每条推文下方出现「翻译」按钮，按需点击。
- **20+ 种目标语言**：简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Español、Русский 等。
- **引用推文**：引用内容也可以一起翻译（可关闭）。
- **个人简介**：可在个人主页翻译用户简介（默认关闭）。
- **个人主页提前翻译**：大模型模式下提前翻译博主主页前 12 条，滚动时更少等待（可关闭）。
- **随时看原文**：鼠标移到译文上可「隐藏」；隐藏后出现「显示译文」小胶囊。
- **服务来源可见**：译文下方可显示「本地 / Google / AI」等实际来源。
- **批量与并发**：大模型按 4–8 条分组并行请求，先返回的译文先显示。
- **自动降级**：「自动」模式优先用 Chrome 本地翻译；不支持或失败时自动改用 Google。

### 复制与摘录

- **推文一键复制**：鼠标移到推文上，操作栏出现「复制」，复制正文纯文本。
- **文章一键复制**：标题旁的「复制全文」复制标题、正文段落、小标题、列表、引用和图片说明。
- **完整链接**：被 X 截断的链接会还原成完整 URL，保留换行、段落和列表。
- **只复制原文**：不包含译文、评论或引用推文；中文推文同样可用，不依赖是否触发翻译。
- **不联网**：复制只在点击时写入本机剪贴板。

### 交给 Agent

- **超级复制**：把正文、永久链接、作者、发布时间、正文外链、引用推文和图片整理成 `xtr.capture/1` JSON，发送到你配置的 Agent。
- **处理方式可选**：只保存原文 / 只整理分类 / 整理并分析；主按钮使用默认模式，旁边的 `▾` 可对本次临时切换。
- **记个想法**：把当前推文/文章作为上下文，加上你写的一句话（可留空），以 `target: "idea"` 发送给想法教练。
- **选中即引用**：先选中一段正文，再点「记个想法」，选中内容会作为 `idea.excerpt` 一并发送。
- **独立开关（0.5.1）**：可以保留「存知识库 / 存全文」，同时隐藏「记个想法」入口。
- **失败可重试**：超级复制失败会保留剪贴板内容并提供「重试」；想法发送失败会保留弹窗和输入，不清空你的文字。
- **重复提示**：接收端返回 `status: "duplicate"` 时，想法会提示「这条想法已经记过了」，不会假装重新交接。

### 工程与隐私

- **多种翻译服务**：Chrome 本地、Google 免费接口、OpenAI 兼容大模型、Microsoft Translator、MyMemory。
- **本地路由友好**：支持 Magpie、Ollama、LM Studio、LiteLLM、One API 等常见本地服务，并可自动扫描端口。
- **无遥测**：没有统计、远程配置或远程代码；API Key 只保存在本机 `chrome.storage.local`。
- **最小权限**：内容脚本只匹配 X 域名；访问自定义 Agent/模型地址时，Chrome 会单独询问一次。

---

## 安装

### 从 Release 安装（推荐）

1. 打开 [最新 Release](https://github.com/charlesAI-star/x-translate-plugin/releases/latest)，下载 `x-translate-plugin-<版本>.zip`。
2. 解压到一个固定目录，**不要直接删除解压后的文件夹**。
3. 打开 `chrome://extensions`，开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择包含 `manifest.json` 的文件夹。
5. 打开或刷新 `https://x.com`。

要求：

- **Chrome 116+** 可以安装和使用 Google / 大模型等翻译服务。
- **Chrome 内置翻译需要 Chrome 138+**；旧版 Chrome 会自动改用 Google。
- Chrome 不能直接安装 zip，必须先解压。

### 从源码安装

```bash
git clone https://github.com/charlesAI-star/x-translate-plugin.git
cd x-translate-plugin
```

然后按上面的第 3–5 步加载这个目录。扩展本身没有构建步骤；`npm install` 只用于跑测试。

### 更新

1. 用新版本文件夹替换旧文件夹（或重新解压到新目录）。
2. 在 `chrome://extensions` 点击扩展卡片上的刷新按钮。
3. 刷新已经打开的 X 页面，内容脚本才会重新注入。

设置、Token 和缓存保存在 `chrome.storage.local`，更新扩展不会清空。更新后建议在设置页底部确认版本号。

---

## 快速开始

| 我想…… | 最少要做什么 |
| --- | --- |
| 看懂时间线 | 安装后保持默认「自动（本地优先）」即可 |
| 获得更自然的译文 | 设置 → 翻译服务 → 大模型，填 DeepSeek / OpenAI / Magpie 等 |
| 把内容存进知识库 | 运行一个实现 Agent 接口的服务，设置页启用超级复制并填接收地址 |
| 把内容交给想法教练 | 同上，并保持「显示『记个想法』」开启 |
| 只复制文字 | 安装后直接点「复制 / 复制全文」，不需要配置任何服务 |

配置 Agent 的最短路径：

1. 启动你的 Agent，确保有 `POST /ingest` 和 `GET /health`。
2. 设置页 → **超级复制** → 打开「启用超级复制」。
3. 填写接收地址，例如 `http://127.0.0.1:8787/ingest`；远程服务建议填 Token。
4. 点「测试连接」。Chrome 询问权限时选择允许。
5. 回到 X，点「存知识库」或「记个想法」。

---

## 使用指南

### 翻译

**自动模式（默认）**

向下滚动时间线，遇到与目标语言不同的推文时，原文下方会出现译文：

```text
This is a tweet about AI.
────────────────────────
这是一条关于人工智能的推文。
本地 · 隐藏
```

- 译文左侧的蓝色竖线表示这是翻译内容。
- 鼠标移到译文上，可以看到实际使用的服务来源和「隐藏」按钮。
- 点「隐藏」后译文收起，原文下方出现「显示译文」小胶囊；再点一次恢复。
- 工具栏弹窗里可以临时关掉自动翻译，或点「翻译当前页」。

**手动模式**

在弹窗或设置页关闭「自动翻译可见推文」后，每条推文下方会出现「翻译」按钮，只有点击才翻译。

**换目标语言**

弹窗里可以直接切换；设置页里也可以改。切换后，当前页面已有的译文会被清除并按新语言重新翻译。

**跳过某些内容**

- 默认跳过已经是目标语言的推文；关闭「跳过已经是目标语言的推文」后，可以做「繁体 → 简体」这类转换。
- 不想翻译某条：自动模式下点译文上的「隐藏」；手动模式下不点「翻译」。
- 太短的内容（如 `lol`、`+1`）会按「最短翻译长度」跳过。

### 一键复制

- **推文**：鼠标移到推文上，操作栏出现「复制」，点击复制正文纯文本。
- **文章**：标题旁的「复制全文」复制标题和正文，包括段落、小标题、列表、引用和图片说明。
- 被 X 截断的链接会展开成完整 URL；换行、段落和列表会保留。
- 复制的是**原文**，不包含译文、评论或引用推文；图片、视频和投票不会复制。
- 复制只在点击时写入本机剪贴板，不发送网络请求。

### 超级复制（存知识库 / 存全文）

**准备 Agent**

接收端需要实现 [Agent 接口约定](docs/super-copy-agent-api.md)，至少提供：

- `POST /ingest`：接收 `xtr.capture/1` JSON。
- `GET /health`：给设置页的「测试连接」使用。

推荐在 2 秒内返回 2xx，把耗时的分类/分析放到后台异步处理。

**配置扩展**

1. 设置页 → **超级复制** → 打开「启用超级复制」。
2. 填写 **Agent 接收地址**：
   - 本机：`http://127.0.0.1:8787/ingest`
   - 远程：`https://agent.example.com/ingest`
3. 远程服务建议填写 **Token**，会以 `Authorization: Bearer <token>` 发送。
4. 点「测试连接」确认 `/health` 可访问；首次保存或测试时 Chrome 会询问是否允许访问该地址。
5. 选择 **默认处理方式**：
   - **整理并分析**（推荐）：生成标题、分类、标签、摘要和要点；
   - **只整理分类**：只生成标题、分类和标签，稍后由 Agent 的每周整理处理；
   - **只保存原文**：只落盘，不调用模型。

**发送**

- 推文操作栏点「存知识库」；文章标题旁点「存全文」。
- 扩展会先把正文（文章含标题）和永久链接复制到剪贴板，再把结构化 JSON 发给 Agent。
- 想对这一次临时换模式，点主按钮旁的 `▾`，选择「仅保存原文 / 整理分类 / 整理并分析」。
- 发送失败时 toast 提供「重试」，剪贴板内容仍然保留。
- 接收端返回 `status: "duplicate"` 时，会提示内容已在知识库中。

**发送内容**

- 推文/文章正文：链接已展开，保留换行和列表，不包含译文。
- 永久链接、作者、发布时间、页面标注的语言。
- 正文外链（已去重）。
- 引用推文：只展开一层；文章不发送引用。
- 图片：`type: "image"` 的 URL、预览图、描述和图片说明；视频/GIF 暂不保证提供。
- 本次 `processingMode`。

整串 thread **暂未实现**，payload 里的 `thread` 目前是 `null`，接收端可以先忽略。

### 记个想法（交给想法教练）

「记个想法」和「存知识库」并列，但用途不同：前者适合把刷到的内容变成自己的问题、判断或待办；后者适合建立可检索的知识库。

**开关组合（0.5.1）**

设置页 → 超级复制：

| 启用超级复制 | 显示「记个想法」 | 页面上的入口 |
| --- | --- | --- |
| 关 | 任意 | 不显示「存知识库 / 存全文」和「记个想法」 |
| 开 | 开（默认） | 显示「存知识库 / 存全文」+「记个想法」 |
| 开 | 关 | 只显示「存知识库 / 存全文」 |

关闭「显示『记个想法』」不会影响知识库入口，也不会改变已保存的 Agent 地址和 Token。

**使用**

1. 在推文操作栏点「记个想法」，或在文章标题旁点「记个想法」。
2. 如果先在正文里选中了一段文字，弹窗会显示「选中的原文」，并放入 `idea.excerpt`。
3. 在输入框写一句话描述你的想法；**留空也可以**，想法教练会来问你。
4. 点「发送」或按 `Ctrl/Cmd + Enter`。
5. 成功后提示「已交给想法教练」；接收端返回 `duplicate` 时提示「这条想法已经记过了」。
6. 失败时弹窗保持打开、输入内容不清空，可以直接再点「发送」重试。
7. 点「取消」、按 Esc 或点遮罩关闭都不会发送。

**边界**

- 不复制到剪贴板。
- 不发送 `processingMode`、`quoted`、`thread`；`content` 仍是完整的推文/文章正文，作为教练理解上下文的材料。
- 不会自动把收藏或时间线内容转成想法，也不做批量转换或整串 thread 提取。
- `idea.text` 上限 2000 字，`idea.excerpt` 上限 1000 字。
- 想法 ID 为 `x:idea:<hash>`，由来源 ID、想法文本和选中原文稳定生成；相同内容重试是幂等的，修改文本会产生新 ID。

**超级复制 vs 记个想法**

| | 存知识库 / 存全文 | 记个想法 |
| --- | --- | --- |
| 目标 | 知识库 Agent | 想法教练 |
| `target` | 缺失 | `"idea"` |
| 剪贴板 | 会复制正文和链接 | 不复制 |
| 处理方式 | `save` / `classify` / `full` | 由教练决定 |
| 典型内容 | 文章、资料、参考链接 | 你的判断、问题、待办 |

---

## 翻译服务

| 服务 | 需要 Key | 文本去哪里 | 适合 |
| --- | --- | --- | --- |
| **自动（本地优先）** | 否 | 优先本机，失败时 Google | 默认，零配置 |
| **Chrome 内置翻译** | 否 | 本机 | 隐私敏感、日常阅读 |
| **Google 翻译** | 否 | Google | 备用，可能限流 |
| **大模型（OpenAI 兼容）** | 视服务 | 你配置的服务 | 质量最好，网络用语/长文 |
| **Microsoft Translator** | 是 | Azure | 稳定、有免费额度 |
| **MyMemory** | 否 | MyMemory | 临时备用 |

### 自动 / Chrome 本地翻译

- 「自动」优先使用 Chrome 内置翻译，免费、在本机运行，文本不离开电脑。
- Chrome 按「源语言 → 目标语言」下载模型。第一次遇到某个语言对时，页面底部会提示「启用本地翻译」；点一次才会开始下载。这是 Chrome 的用户手势要求，无法完全静默。
- 不点也没关系：扩展会继续用 Google，翻译不会中断。
- 也可以在设置页点「测试当前配置」预先下载英语 → 目标语言的模型。
- Chrome 本地翻译不是所有语言对都支持；不支持时自动降级到 Google。
- 需要 Chrome 138+。旧版 Chrome 会直接使用 Google。

### 大模型（OpenAI 兼容）

适合网络用语、反讽、长推文，译文通常比传统机器翻译自然。支持任何 OpenAI 兼容的 `/chat/completions` 接口。

**DeepSeek（推荐，便宜且中文好）**

1. 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 创建 API Key。
2. 设置页 → 翻译服务 → 大模型 → 预设选「DeepSeek」。
3. 填写 API Key；地址和模型会自动填好：
   - Base URL：`https://api.deepseek.com/v1`
   - 模型：`deepseek-chat`
4. 保存设置，Chrome 询问时允许访问 `https://api.deepseek.com/*`。
5. 点「测试当前配置」确认能返回译文。

**其他预设**

| 预设 | Base URL | 模型示例 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini`（可改成账号可用模型） |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| Moonshot / Kimi | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` |
| OpenRouter | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat` |
| Ollama（本地） | `http://localhost:11434/v1` | `qwen2.5:7b` |
| LM Studio（本地） | `http://localhost:1234/v1` | 本地模型名 |
| Magpie（本地路由） | `http://127.0.0.1:3425/v1` | `auto/glm-5.3-flash` 等路由组 |

**本机 Magpie 路由**

如果你已经装了 [Magpie](https://github.com/yetone/magpie)（菜单栏里的本地 AI 网关）：

1. 确认 Magpie 已经启动。默认网关是 `http://127.0.0.1:3425/v1`，默认 Key 是 `magpie`。
2. 设置页 → 翻译服务 → **大模型（OpenAI 兼容）**。
3. 预设选 **Magpie（本地路由）**；或者点 **自动检测本地服务**，在扫描结果里点 Magpie。
4. 点 **获取模型**，从列表里选一个 `provider/model` 或 `group/...` 路由组。
5. 保存设置，并在 Chrome 询问时允许访问 `127.0.0.1`。

「自动检测」会扫描 `127.0.0.1` 上的常见端口：Magpie（3425）、Ollama（11434）、LM Studio（1234）、LiteLLM（4000）、One API / New API（3000）、vLLM（8000）等。检测只负责填入 Base URL 和模型列表，**不会自动切换你的翻译服务**；只有你选择「大模型」并保存后才会使用。

- 本地 Ollama / LM Studio / Magpie 通常不需要真实 Key（Magpie 默认填 `magpie`）。
- 文本是否离开本机取决于 Magpie 背后的路由：转到本地模型就在本机处理，转到云端 provider 就会发给对应的云端服务。
- 大模型按 4–8 条分组并行请求，超长推文会分段翻译后拼接。
- 博主主页可提前翻译前 12 条（默认开启），会增加少量调用，但滚动更顺畅。
- 速度主要取决于模型：带 `flash` / `mini` / `fast` 的通常更快；带 `pro` / `max` / `thinking` 的推理模型会慢一些。
- API Key 只保存在本机 `chrome.storage.local`，不会同步到云端，也不会进入 X 页面。

### Google / Microsoft / MyMemory

- **Google**：无需 Key，使用 `translate.googleapis.com` 的免费接口；可能被限流（429），也不保证长期稳定。
- **Microsoft Translator**：在 Azure 门户创建 Translator 资源，填写 Key 和区域；免费层每月约 200 万字符。
- **MyMemory**：无需 Key，但每日额度较小，长文本会分段；质量一般，只建议备用。可选填邮箱提高额度。

---

## Agent 接口

完整规范见 [docs/super-copy-agent-api.md](docs/super-copy-agent-api.md)。摘要：

- 扩展向配置的接收地址发送 `POST`，请求体是 `xtr.capture/1` JSON。
- 接收端应在 2 秒内返回 2xx，长任务异步处理。
- `GET /health`（同源根路径）用于设置页的「测试连接」。
- 可选 `Authorization: Bearer <token>`；远程部署建议 HTTPS + Token。
- `Idempotency-Key` 会填为 capture 的 `id`；重复投递返回 `status: "duplicate"`。
- 请求体上限建议 2 MB；超长正文会被截断并标记 `content.truncated: true`。
- 可选 `processingMode`：`save` / `classify` / `full`。旧接收端可以忽略。
- 可选 `target: "idea"` 和 `idea: { text, excerpt }`：必须分流到想法教练，不能写入知识库。

推文 capture 示例：

```json
{
  "schema": "xtr.capture/1",
  "id": "x:tweet:1234567890",
  "capturedAt": "2026-12-03T10:30:00.000Z",
  "source": {
    "platform": "x",
    "type": "tweet",
    "url": "https://x.com/alice/status/1234567890",
    "author": { "name": "Alice", "handle": "alice" },
    "publishedAt": "2026-12-02T18:00:00.000Z",
    "language": "en"
  },
  "content": { "title": null, "text": "推文正文…", "truncated": false },
  "links": [{ "url": "https://example.com/full/path", "text": "example.com/…" }],
  "quoted": null,
  "media": [],
  "thread": null,
  "processingMode": "full",
  "client": { "name": "x-translate-plugin", "version": "0.5.1" }
}
```

「记个想法」只替换/增加目标相关字段：

```json
{
  "schema": "xtr.capture/1",
  "id": "x:idea:1a2b3c4d5e6f7890-1k",
  "target": "idea",
  "idea": {
    "text": "这个思路可以用在周报自动化上",
    "excerpt": "用户选中的原文，最多 1000 字"
  },
  "content": { "title": null, "text": "完整推文正文，作为上下文。", "truncated": false },
  "client": { "name": "x-translate-plugin", "version": "0.5.1" }
}
```

实际 payload 还包含 `capturedAt`、`source`、`links`、`media`；想法 payload **不包含** `processingMode`、`quoted`、`thread`。

**兼容性提醒**

旧接收端如果完全忽略 `target`，会把想法当成知识条目保存。接收端升级前，建议先不要开启「记个想法」；或者让接收端对不支持的 `target` 返回 `400`（例如 `error.code: "unsupported_target"`），不要静默按知识库处理。

---

## 设置参考

### 翻译

| 设置 | 说明 |
| --- | --- |
| 启用翻译 | 总开关。关闭后不翻译、不显示译文和复制按钮。 |
| 自动翻译可见推文 | 滚动到推文时自动翻译。关闭后改为每条推文下方的「翻译」按钮。 |
| 目标语言 | 只翻译与目标语言不同的推文。 |
| 跳过已经是目标语言的推文 | 例如目标为中文时跳过中文推文；关闭后可用于「繁体 → 简体」。 |
| 翻译引用推文 | 推文里嵌套的引用内容也翻译。 |
| 翻译个人简介 | 在个人主页翻译用户简介，默认关闭。 |
| 显示翻译服务标签 | 在译文下方显示「本地 / Google / AI」等来源。 |

### 高级

| 设置 | 说明 |
| --- | --- |
| 个人主页提前翻译 | 在博主主页提前翻译前 12 条推文（仅大模型模式），会增加少量模型调用。 |
| 最短翻译长度 | 小于该长度的内容跳过，避免翻译 `lol`、`+1`。 |
| 调试日志 | 在 X 页面控制台输出扫描和请求日志。 |
| 清除翻译缓存 | 清空本机翻译缓存，不删除设置。 |
| 恢复默认设置 | 重置扩展设置；已保存的 Key/Token 也会被清空。 |

### 超级复制 / 记个想法

| 设置 | 说明 |
| --- | --- |
| 启用超级复制 | 显示「存知识库 / 存全文」，并允许发送到 Agent。关闭后两个动作都不显示。 |
| 显示「记个想法」 | 在超级复制启用时额外显示「记个想法」；关闭后只保留知识库入口。默认开启。 |
| Agent 接收地址 | 接收 `xtr.capture/1` 的 HTTP 地址，例如 `http://127.0.0.1:8787/ingest`。 |
| Agent Token | 可选；远程服务建议填写，会以 `Authorization: Bearer` 发送。 |
| 默认处理方式 | 主按钮的默认行为：整理并分析 / 只整理分类 / 只保存原文；`▾` 可对本次临时切换。 |
| 包含引用推文 | 超级复制是否带上引用推文的正文、链接和图片。 |
| 包含图片 | 超级复制和记个想法是否带上图片 URL、描述和说明。 |

---

## 隐私与权限

### 数据流

| 动作 | 发送什么 | 发到哪里 |
| --- | --- | --- |
| 自动 / Chrome 本地翻译 | 需要翻译的文本 | 本机 |
| Google / MyMemory / Azure | 需要翻译的文本和语言参数 | 对应翻译服务 |
| 大模型 | 需要翻译的文本和提示词 | 你配置的 API 地址 |
| 一键复制 | 当前推文/文章文本 | 本机剪贴板 |
| 超级复制 | capture JSON + Token | 你配置的 Agent |
| 记个想法 | capture JSON + `idea` + Token | 同样是你配置的 Agent |

### 权限

- `storage`：保存设置、Token 和翻译缓存。
- 固定 host 权限：X 域名，以及 Google / MyMemory / Microsoft 翻译接口。
- 可选 host 权限：`https://*/*`、`http://*/*`，只在你配置大模型或 Agent 地址并保存/测试时，由 Chrome 询问授权。
- 内容脚本只匹配 `x.com`、`twitter.com`、`mobile.twitter.com`，不会读取其他网站内容。
- 没有分析、统计、远程配置或远程代码。
- API Key 和 Token 只保存在本机 `chrome.storage.local`，不参与 Chrome 同步。

---

## 已知限制

- **X 的 DOM 会变**。本项目使用 X 当前的选择器（如 `[data-testid="tweetText"]`）；X 改版后可能需要更新 `content.js`。
- **安装/更新后需要刷新 X 页面**，内容脚本才会重新注入。
- **X 是单页应用**。极少数情况下新推文没有被扫描到，向下滚一下或刷新页面即可。
- **文章内容有边界**：支持标题、段落、小标题、列表、引用和图片说明；代码块、复杂嵌入可能不完整。
- **一键复制只复制文字**：图片、视频和投票不会复制；未渲染完的长文章只能复制当前已加载部分。
- **超级复制需要 Agent**：扩展不内置知识库，也不负责分类/分析。
- **thread 和视频暂未完成**：`thread` 当前为 `null`；`media` 只保证图片，视频/GIF 接收端应忽略不认识的类型。
- **记个想法需要接收端支持 `target: "idea"`**：旧接收端可能把想法误存为知识；升级前先关掉该入口。
- **元数据可能缺失**：作者、发布时间、文章链接等字段依赖 X DOM，特殊页面可能为空；正文和链接仍会发送。
- **Chrome 本地模型按语言对下载**：会占用磁盘空间，首次下载需要点一次「启用本地翻译」。
- **免费接口不稳定**：Google 可能 429，MyMemory 有每日额度；长期使用建议大模型或 Azure。
- **译文仅供参考**：机器翻译可能出错，重要内容请对照原文。

---

## 开发与测试

### 目录结构

```text
manifest.json          MV3 清单
background.js          Service Worker：翻译请求、缓存、限流、Agent 转发
content.js             内容脚本：扫描推文/文章、翻译、复制、超级复制、记个想法
content.css            译文、按钮、弹窗和提示样式
popup.html/css/js      工具栏弹窗
options.html/css/js    设置页
lib/shared.js          语言表、默认设置、设置合并
lib/core.js            语言启发式、文本分段、响应解析（可在 Node 中测试）
lib/providers.js       Google / MyMemory / LLM / Azure 客户端
docs/super-copy-agent-api.md  Agent HTTP 接口约定
icons/                 图标
test/                  Node 单元测试 + 浏览器端到端测试
```

### 单元测试

无需安装扩展依赖：

```bash
node --test test/*.test.js
```

或：

```bash
npm install
npm test
```

当前为 **35 个单元测试**。

### 端到端测试（可选）

端到端测试会在本机启动 Chrome for Testing，加载扩展，打开模拟 X 页面，并把翻译服务指向本地 mock 接口。当前覆盖 **24 项检查**，包括：

- 外语推文、引用推文、文章和列表翻译
- 隐藏/显示译文、手动模式、新推文插入
- 个人主页提前翻译
- 推文/文章一键复制和剪贴板内容
- 推文/文章超级复制：payload 字段、引用、图片、处理模式
- 记个想法：`target=idea`、选中原文、空输入、取消、失败保留输入、重复提示
- 独立开关：关闭「记个想法」后入口隐藏，「存知识库」仍可见
- 设置页 `/health` 测试、弹窗和设置页渲染、模型列表读取

运行：

```bash
npx @puppeteer/browsers install chrome@stable --path .cache/chrome
npm install
CHROME_PATH="$PWD/.cache/chrome/chrome/mac_arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" npm run test:e2e
```

如果路径不同，把 `CHROME_PATH` 换成实际的 Chrome for Testing 可执行文件。测试只访问本地 `127.0.0.1` 和 mock 接口，不会登录或操作真实 X 账号。

### 调试

- 设置页勾选「调试日志」，打开 X 页面开发者工具，筛选 `[X 翻译]`。
- 在 `chrome://extensions` 点击扩展的「Service Worker」链接，查看后台日志和缓存。
- 修改代码后：刷新扩展卡片 → 刷新 X 页面。

### 发布流程

1. 同步修改 `manifest.json`、`package.json` 和 `package-lock.json` 的版本号。
2. **同步更新 README**（功能、设置、使用方式、版本示例）和 `docs/super-copy-agent-api.md` 中受影响的版本/协议说明。
3. 运行 `npm test` 和 `npm run test:e2e`，确认全部通过。
4. 从 `main` 拉分支，提 PR；CI 通过后合并。
5. 打 `vX.Y.Z` tag，构建包含 `manifest.json`、扩展文件和 README 的 zip，作为 GitHub Release 附件上传。

---

## 与现成项目的关系

调研过同类项目后，最接近需求的是：

- **[Kiss Translator / 简约翻译](https://github.com/fishjar/kiss-translator)**：GPL-3.0，浏览器扩展 + 油猴脚本，支持 X、Google/Microsoft/DeepL/OpenAI/DeepSeek 等，双语对照、规则订阅、术语库，功能非常完整。**如果你不想自己维护代码，直接用它是更省事的选择。**
- **[沉浸式翻译](https://immersivetranslate.com/)**：闭源但非常成熟，支持 X、PDF、字幕等，免费版可用 Google/Microsoft 等。

本项目没有直接 fork 上述项目，原因是：

1. 它们都是通用整页翻译工具，代码量和权限范围远大于「只处理 X」这个需求；
2. Kiss Translator 是 GPL-3.0，直接改造后分发需要遵循 GPL；
3. 本项目想做的是：**X-only、默认零配置、本地优先、代码短到可以自己审计和改**，并在翻译之外补齐「复制 / 存知识库 / 记个想法」这条采集链路。

X 页面的选择器思路参考了 [kiss-rules](https://github.com/fishjar/kiss-rules)（`tweetText`、`twitterArticle`、`UserDescription`），但代码是独立实现的，没有复制其源码。

---

## 版本与分支

- `main` 始终保持可安装、单元测试通过；功能开发从 `main` 拉分支，通过 Pull Request 合并。
- 发布时同步更新 `manifest.json`、`package.json`、`package-lock.json` 和 README，提交后打 `vX.Y.Z` tag。
- `dist/`、`*.zip`、`node_modules/`、`.env`、密钥和本地缓存不会提交到 Git；发布包作为 GitHub Release 附件上传。
- API Key 只保存在本机 `chrome.storage.local`，不要写进源码、README、Issue 或提交记录。

## License

MIT。见 [LICENSE](LICENSE)。

本项目与 X Corp. 无关。
