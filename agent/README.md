# 个人助理 Agent

本地个人助理 Agent，从知识库起步：接收浏览器扩展 [x-translate-plugin](../README.md) 的「超级复制」内容和手动收藏，完成整理、分类、分析、每周全量复盘，并提供 Web UI 和 CLI。当前已启用「知识管家」「想法教练」「任务回顾管家」和健康助手 v0（只在本机用规则识别指标，不调用模型），提供显式创建的跨专家案例工作区、汇总待办/案例/运行的助理首页，以及采集页「助理推荐」的本地规则路由和条目手动改派；后续按 [专家 Agent 契约](docs/agent-contract-v0.md) 继续扩展更可靠的自动路由和更多专家。

- 接收协议：[`docs/super-copy-agent-api.md`](../docs/super-copy-agent-api.md)（`POST /ingest`、`GET /health`）
- 分析引擎：本机 **Claude Code CLI**（无 Anthropic API Key 也能用）
- 存储：SQLite + 原始 JSON + Markdown
- 专家注册表与运行轨迹：内置 `knowledge / idea / health / task`，四个专家均已启用；健康助手 v0 只在本机做规则识别，不调用模型；每次处理记录任务、耗时、模型、提示词版本和结果快照
- 助理推荐：采集页可选「助理推荐」，由 `lib/router.js` 在本机按关键词和健康指标打分选择专家（不调用模型、不访问网络）；结果附带原因和信号，最高分并列时会先按建议处理，同时在收件箱生成「确认负责专家」提案，也可以随时在条目详情里改派
- 分类：固定的一级分类需你批准才能调整，非固定一级分类和二级分类可由每周 Agent 自主调整
- 处理模式：`save`（只保存）/ `classify`（只整理分类）/ `full`（整理并分析）
- 媒体与推文串：保存图片、视频封面、时长和同一作者的整串推文
- 手动收藏页：打开 `/capture` 用富文本记录文字、链接和图片；也可以从手机通过域名访问
- 远程 Web：域名登录密码后可查看知识库、搜索内容并从菜单切换到「新增内容」
- 认证：Bearer Token 或密码登录（密码哈希保存在本机，会话保存在 SQLite）
- 运行方式：macOS `launchd` 开机自启与崩溃重启；可选 SSH 反向隧道 + Caddy HTTPS 远程访问

---

## 快速开始

要求：

- Node.js **>= 22.13**（使用内置 `node:sqlite`）
- 已安装并登录 Claude Code CLI：`claude --version` 能正常运行
- 本机端口 `8787` 未被占用（可在 `config.json` 修改）
- 如需自定义配置，先复制模板：`cp agent/config.example.json agent/config.json`（`config.json` 已被 Git 忽略）

```bash
# 在项目根目录
node agent/server.js
```

打开 <http://127.0.0.1:8787> 进入个人助理管理页；手动收藏页在 <http://127.0.0.1:8787/capture>。设置远程密码后，手机或另一台电脑打开域名根路径即可登录查看知识库，侧栏「新增内容」进入富文本收藏页，收藏页右上角「查看知识库」返回列表。

远程访问要经过 VPS 和 SSH 反向隧道，每次请求都有固定往返延迟。服务端为此做了几项优化：首屏用 `/api/bootstrap` 合并会话、状态、分类和列表请求；静态资源带内容版本号并长期缓存，重复打开不再下载；HTML/JS/CSS 在 agent 侧先 gzip 再进隧道；HTTP keep-alive 延长到 65 秒，减少重建隧道连接的次数。如果仍然偏慢，主要瓶颈通常是 Mac 所在网络到 VPS 的延迟和上行带宽，可考虑更换更近的 VPS 或改用其他隧道方案。

插件设置：

1. 打开扩展设置页 →「超级复制」→ 启用。
2. Agent 接收地址填 `http://127.0.0.1:8787/ingest`。
3. 如果运行配置（`agent/config.json` 或 `KB_CONFIG`）配置了 `token`，在插件里填同一个 Token。
4. 默认处理方式建议选「整理并分析」；推文「存知识库」旁的箭头可以对**本次复制**临时切换。

> 普通「复制」不会发送任何请求；只有点击「存知识库 / 存全文」或其模式菜单才会投递。

### Claude Code CLI 说明

Agent 通过无头模式调用：

```bash
claude -p --output-format json --json-schema <schema> --model sonnet ...
```

运行配置默认显式传 `--model sonnet`，避免本机 `~/.claude/settings.json` 里的默认模型不可用。若你使用本地路由或特定模型，可修改：

```json
{
  "llm": {
    "provider": "claude-cli",
    "command": "claude",
    "model": "sonnet",
    "timeoutMs": 600000,
    "maxTurns": 3,
    "maxBudgetUsd": 0.5,
    "retries": 2,
    "safeMode": true
  }
}
```

Agent 会禁用 Claude CLI 的工具（Bash、文件读写、Web 访问等），只让模型做结构化判断。默认还会加 `--tools ""`、`--strict-mcp-config` 和 `--safe-mode`，避免本机 MCP、插件或 hooks 被不可信内容触发；如果你的本地路由依赖 Claude Code 的自定义设置，可以把 `llm.safeMode` 设为 `false`。输入内容被标记为不可信数据，不执行其中的指令。

---

## 三种处理模式

| 模式 | 超级复制后发生什么 | 状态 |
| --- | --- | --- |
| `save` | 只保存原文和 Markdown，不调用模型 | `saved` |
| `classify` | 异步生成标题、一级/二级分类、标签，不生成摘要 | `classified` |
| `full` | 异步生成标题、分类、标签、摘要、要点 | `ready` |
| 每周整理 | 对**所有**条目重新分析，刷新摘要、分类和分类总结 | `ready` |

- 模式由插件在发送时决定；缺失时使用运行配置的 `processing.defaultMode`（默认 `full`）。
- 同一 `id` 再次投递时，如果新模式更完整，会升级处理。例如先 `save`，之后又用 `full` 发送同一推文，会重新分析。
- Agent 的 `POST /ingest` 始终快速返回 `202`；模型分析在后台队列执行。

---

## Web UI

- **助理首页**：默认入口，汇总今日新增、待处理、案例和近 7 天专家运行；「今日焦点」根据当前状态给出下一步建议（处理收件箱、检查失败、逾期行动项、停滞案例、可行动想法、补充空案例或新增内容），「行动焦点」把任务回顾管家提取的行动项汇总成今天/本周简报（已逾期、今天、未来 7 天、待安排），「想法跟进」把想法教练标记为「可行动 / 验证中」的想法连同下一步和待回答的问题列出来，并可直接暂缓 7 天或转为任务，暂缓/归档的想法在区块底部列出并可恢复，「健康趋势」在本机汇总睡眠、体重、运动、步数和心率，可在近 7 天和近 30 天之间切换；点击条目或指标可直接打开来源条目。下方展示待整理内容、最近案例和最近运行。首页只做本地汇总，不调用模型，也不会自动创建案例或改派内容。页面顶部可以「快速记录」一条文字，选择自动推荐或指定专家后直接入队整理；首页还有全局搜索，按关键词在本机查找全部专家的条目、案例和案例笔记并分组展示。点「复制简报」会把概览、今天的行动焦点、想法跟进和近 7 天健康趋势拼成本地 Markdown 复制到剪贴板，健康部分只含本机汇总并注明不构成医疗建议。「本周回顾」在本机汇总近 7 天勾选完成的行动项、新想法、案例变化（新建/更新/笔记/专家纪要）和健康趋势，概览会与上一个 7 天对比并标出差额；可直接打开来源条目或案例，点「复制回顾」把同一份内容复制成 Markdown；「下周建议」会列出逾期行动项、可行动想法和超过 7 天未更新的进行中案例。回顾不调用模型，也不包含案例笔记原文。
- **新增内容**：侧栏顶部的主按钮，进入富文本收藏页；收藏页可以选择「助理推荐」，或直接保存到知识管家、想法教练、任务回顾管家、健康助手，还可以选择一个进行中的案例，保存后自动把新条目加入该案例。「助理推荐」只用本地规则打分，保存后会提示实际交给哪位专家。
- **想法教练**：在收藏页选择「想法教练」保存想法后，后台会生成核心表述、关键假设、值得追问的问题和下一步，并标记当前阶段（种子 / 发散中 / 验证中 / 可行动）。想法不使用知识分类，也不会进入知识管家的列表和统计。助理首页的「想法跟进」会按阶段汇总已整理想法，优先展示可以行动和验证中的条目；每条可以直接「暂缓 7 天」或「转为任务」，转为任务会用想法的核心表述和下一步创建一条任务条目、交给任务回顾管家整理行动项，并在想法上保留链接，重复点击不会创建第二条。内容详情里还可以「不再跟进」或「恢复跟进」，暂缓/归档的想法不会出现在跟进区，重新整理后状态仍会保留；跟进区底部会列出最近暂缓/归档的想法，可以直接恢复。如果模型缺少关键信息、无法可靠梳理，会在收件箱生成一条「专家提问」，选择回答后会结合回答重新整理；整理把握较低时也会询问「保留这次结果还是重新整理」。
- **任务回顾管家**：在收藏页选择「任务回顾管家」保存内容后，后台会提取行动项（标题、截止日期、优先级和下一步）并生成简短回顾。任务不使用知识分类，也不会进入知识管家的列表和统计。助理首页会把所有任务条目的行动项按「今天 / 本周」汇总，按已逾期、今天、未来 7 天、待安排分组，并去掉重复项；每条行动项可以直接点「完成」，已完成的行动项会从简报中移除，简报会显示近 7 天完成了多少项，也可以在内容详情里勾选或恢复。任务关键信息存在歧义时同样会在收件箱提问，回答后重新整理；回顾把握较低时同样会询问是否保留结果。内容详情里可以点「编辑」调整行动项的截止日期和优先级，保存后立即写入本机，重新整理后仍会保留。
- **健康助手**：在收藏页选择「健康助手」保存运动、睡眠或体检记录后，后台只在本机用规则识别睡眠、体重、运动时长、距离、步数和心率等常见指标，写入结构化指标和摘要。助理首页的「健康趋势」会把这些指标按近 7 天和近 30 天汇总成本地统计（平均睡眠、体重变化、运动总时长等），可在两个时间窗之间切换，点击指标可打开最近一条来源记录。v0 不调用模型、不上传原文、不做云端分析或医疗建议；健康条目不会进入知识管家的列表和统计。
- **收件箱**：全局入口。汇总所有专家待整理的条目和待审批提案（分类提案来自知识管家的每周整理；「确认负责专家」提案来自助理推荐的同分路由；「专家提问」来自想法教练或任务回顾管家在缺少关键信息时的追问），可直接批准/拒绝、选择专家或回答问题；回答会记录为条目笔记并让专家结合回答重新整理。侧栏徽标显示待处理总数，处理完自动减少。
- **专家 / 活跃记录**：全局入口。进入专家或活跃记录时，「知识管家」分组默认收起，避免知识库概念占满侧栏。
- **知识管家**：可折叠分组，收纳全部内容、各处理状态、分类树、每周报告、分类总结、分类管理和回收站；在其他专家页面需要时可以手动展开。知识视图只读取 `agent_id=knowledge` 的条目和统计，不会混入其他专家的数据。
- **全部内容 / 待整理 / 仅保存 / 待分析 / 已分析 / 失败**：按状态筛选。
- **活跃记录**：GitHub 风格热力图，展示最近一年或指定年份每天的新增、想法、分类调整、周整理和 AI 分析；点击日期可筛选当天内容。
- **分类树**：一级分类默认收起，点击名称前的三角展开/收起二级分类；展开状态会记住在浏览器本地。点击一级或二级分类过滤内容；固定分类带「固定」标记。
- **内容详情**：
  - 查看摘要、要点、标签、原文、引用推文、整串推文、链接和图片/视频媒体；
  - 查看「处理轨迹」：每次保存、整理分类或完整分析的状态、耗时、模型、提示词版本和结果快照；
  - 修改「负责专家」：改派会取消正在运行的分析，清空旧专家的摘要、分类、标签和分析结果，把内容重置为待整理并交给新专家重新处理；原条目标题会保留到新结果写入；旧运行轨迹保留；
  - 任务条目的行动项可以直接勾选完成或恢复，完成状态保留在条目分析结果里，重新整理后仍会按标题和截止日期保留；
  - 手动移动分类；
  - 添加、编辑、删除「我的想法」；
  - 立即「完整分析」或「仅整理分类」；
  - 删除/恢复（软删除，进入回收站）；回收站中的条目可以「彻底删除」，同时清除数据库记录、原始 JSON 和 Markdown，并把该条目待确认的路由提案标记为已拒绝；条目正在整理时会提示「正在整理，请勿删除」，删除会终止当前 Claude CLI 调用，恢复后重新入队；删除确认也会再次提醒。
- **专家**：查看已登记专家的领域、接受范围、启用状态、运行次数和最近运行；点击最近运行可打开对应内容。当前四个内置专家均已启用。已启用的专家卡片可以点「查看内容」，打开该专家的条目列表和梳理结果。页面顶部的「路由校准」汇总近 7/30/90 天自动路由、同分确认和后来改派的次数，可在三个时间窗之间切换，只用于观察规则是否准确，不会自动调整规则。
- **案例**：跨专家的共享工作区，由你显式创建标题和想回答的问题。在案例页点「添加内容」从已有条目中选择（可按标题、摘要或专家筛选），内容按专家分组展示，可随时「移出」；条目详情会显示「所属案例」，也可以直接在那里选择一个进行中的案例加入，点击案例可回到案例页。案例内可以填写「案例结论」，并一键复制包含问题、结论、专家纪要和分工条目摘要的 Markdown 简报。点「生成专家纪要」会调用已配置的模型把案例条目整理成总结、共识、分歧、下一步和开放问题；每个非健康条目会附带最多 3 条你写下的笔记和最多 3 条已回答的专家提问作为理解上下文，健康条目只提供数量，原文、指标和健康笔记都不会发送给模型，只有健康条目的案例不会生成纪要。纪要里的每条「下一步」可以一键转为任务，「开放问题」可以一键转为想法：会创建对应专家的条目并挂回案例，重复点击不会重复创建。案例里还可以写「案例笔记」，只在本机保存并进入本地简报，不会发送给模型。案例页顶部的「推进建议」会在本机汇总最近更新时间、内容/笔记/纪要数量，提示写结论、生成纪要、转换纪要条目或推进/归档，并列出最近变化（纪要、笔记、加入内容）；点提示会滚动到对应区块或打开已有操作，不调用模型。案例可以随时归档或恢复，列表支持在「进行中」和「已归档」之间切换。案例只建立关联，不复制或移动原文，纪要也需要你手动触发。
- **每周报告**：查看历史周报、分类变化、手动分类被覆盖的条目、一级分类提案；可以取消/恢复任务或回滚本次分类调整。
- **分类总结**：每次全量整理后按一级分类生成，可导出 Markdown。
- **分类管理**：新建一级/二级分类、改名、归档；一级分类可切换「固定 / 取消固定」。固定分类的改名和归档由 Agent 生成提案，非固定分类由 Agent 直接执行。
- **设置**：配置访问 Token（只保存在浏览器 `localStorage`），复制插件接收地址；设置或清除远程访问密码。设置密码后，其他设备可以通过域名登录，查看知识库并从侧栏切换到「新增内容」。

手动收藏页（`/capture`）不再有单独的标题字段：正文使用富文本编辑器，支持加粗、斜体、小标题、列表、引用、链接和在光标处插入图片。内容以 Markdown 保存，图片上传到本机 `data/uploads/`；保存时图片会归属到条目，彻底删除条目时一并清理。收藏页的「保存到」可以选择知识管家、想法教练、任务回顾管家或健康助手，请求会带上对应的 `agentId`；如果本机有进行中的案例，还会出现「加入案例（可选）」，保存成功后自动把条目加入所选案例，也可以用 `?case=<id>` 预选案例。侧栏「新增内容」和收藏页「查看知识库」可以在两个页面之间切换。

移动、删除、添加想法只会在你主动操作时发生，Agent 不会自动执行。

---

## 每周全量整理

默认每周一 02:00（本机时区，夜间低打扰时段）执行；错过计划时间后，只在计划时段附近或夜间窗口（默认约 00:00–06:00）补跑，白天启动服务不会立即分析；同一 ISO 周已有任务时跳过。也可以在 UI 或 CLI 手动触发。插件默认「整理并分析」会在收到内容后立即入队；如果不想在白天占用机器，可以把插件默认处理方式改成「只保存原文」，让周整理在夜间统一分析。

阶段：

1. **scan**：扫描全部条目和分类统计。
2. **govern**：模型判断二级分类的创建/改名/合并/归档；非固定一级分类可直接创建/改名/归档（每次最多 `maxL1Actions` 条），固定一级分类只生成提案。
3. **analyze**：分批（默认 20 条/批）重新分析**所有**条目，刷新摘要、要点、标签；分类变化有稳定性上限（默认最多 30%，且至少 15 条），避免一次改动过多。
4. **summarize**：按一级分类生成学习总结，包含二级分类小节、主题和学习顺序。
5. **report**：生成周报，列出新增、分析量、分类变化、手动分类覆盖、待确认提案和数据质量。

规则：

- 二级分类由 Agent 自主管理，归档不删除内容；条目会迁移到父级或目标分类。
- 非固定一级分类由 Agent 直接管理；固定一级分类的创建/改名/归档写入 `proposals`，必须在 UI/CLI 中批准。
- 「待归类 / inbox」永远固定且不能归档。
- 你手动设置过的分类允许被每周分析覆盖，但会在周报中标注 `manual_override`；可在周报里复核。
- 回滚只撤销该次任务产生的**分类移动**，不会回滚摘要/标签等分析结果。
- 任务状态保存在 SQLite，服务重启后可以从断点恢复。

相关参数在 `config.json` 的 `weekly`：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用自动周任务 |
| `dayOfWeek` | `1` | 1=周一 … 7=周日 |
| `hour` / `minute` | `2` / `0` | 本机时间；建议放在夜间 |
| `catchUpHours` | `4` | 错过计划时间后的补跑窗口；超过后只在计划时段附近/夜间窗口补跑，设为 `0` 表示不补跑 |
| `analyzeBatchSize` | `20` | 每批分析条数 |
| `analyzeTextChars` | `3000` | 每条送入模型的正文上限 |
| `maxL2Actions` | `8` | 每次最多执行的二级分类调整 |
| `maxL1Actions` | `2` | 每次最多直接执行的非固定一级分类调整 |
| `maxCategoryChangesRatio` | `0.3` | 分类变化上限比例 |
| `minCategoryChanges` | `15` | 分类变化上限的最小值 |
| `maxSummariesPerRun` | `20` | 每次最多生成的分类总结数 |

---

## CLI

CLI 通过 HTTP API 操作正在运行的 Agent：

```bash
node agent/cli.js status
node agent/cli.js list --limit 20
node agent/cli.js list --status saved
node agent/cli.js search 知识库
node agent/cli.js show x:tweet:1234567890
node agent/cli.js notes x:tweet:1234567890
node agent/cli.js note x:tweet:1234567890 "这个思路可以用在周报里"
node agent/cli.js move x:tweet:1234567890 --l1 product --l2 l2_xxx
node agent/cli.js process x:tweet:1234567890 --mode full
node agent/cli.js delete x:tweet:1234567890
node agent/cli.js restore x:tweet:1234567890
node agent/cli.js purge x:tweet:1234567890
node agent/cli.js activity --days 365
node agent/cli.js categories
node agent/cli.js category-fixed ai on
node agent/cli.js weekly run
node agent/cli.js weekly list
node agent/cli.js weekly show 2026-W48-xxxx
node agent/cli.js proposals --status pending
node agent/cli.js approve prop_xxx
node agent/cli.js summaries
```

连接参数：

```bash
KB_ENDPOINT=http://127.0.0.1:8787 KB_TOKEN=your-token node agent/cli.js status
# 或
node agent/cli.js status --endpoint http://127.0.0.1:8787 --token your-token
```

所有命令支持 `--json` 输出原始 JSON。

---

## HTTP API

除 `/health`、`/ingest`、`/api/auth/*` 和 `/api/bootstrap` 外，`/api/*` 需要 Bearer Token 或有效的密码会话 Cookie。`/api/bootstrap` 未登录时只返回登录状态，登录后一次返回首屏所需的会话、状态、分类和条目列表。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/capture` | 手动收藏页（公开静态页，登录后调用 API） |
| `GET` | `/health` | 健康检查，公开 |
| `POST` | `/ingest` | 接收 `xtr.capture/1`，需要 Token 或密码会话；可选 `agentId` 指定专家（默认 `knowledge`，仅接受已启用专家；`auto` 走本地规则路由并返回 `route`） |
| `POST` | `/api/uploads` | 上传图片（PNG/JPEG/WebP/GIF，最大 10 MB），需要 Token 或密码会话 |
| `GET` | `/uploads/:file` | 读取本机上传的图片；本机直连免登录，远程需要密码会话 |
| `POST` | `/api/auth/login` | 密码登录，设置会话 Cookie |
| `GET` | `/api/auth/session` | 当前登录状态 |
| `GET` | `/api/bootstrap` | 首屏合并请求；未登录只返回登录状态，登录后含 `status/categories/agents`，`?entries=1` 时附带列表；支持 `agent_id` 过滤 |
| `POST` | `/api/auth/logout` | 注销当前密码会话 |
| `GET` | `/api/assistant` | 助理首页汇总：待处理/今日新增/案例/停滞案例/近 7 天运行计数，任务简报（今天/本周的行动项分组），想法跟进（按阶段分组的可行动/验证中想法），健康趋势（近 7/30 天本地指标汇总），本周回顾（含与上一个 7 天的对比、下周建议），最近收件箱、案例、运行和更新内容 |
| `GET` | `/api/assistant/brief` | 本地助理简报 Markdown（概览、今天的行动焦点、想法跟进、近 7 天健康趋势），只读拼装、不调用模型，健康部分不含原文 |
| `GET` | `/api/assistant/review` | 本周回顾 JSON 和 Markdown（近 7 天完成行动项、新想法、案例变化、健康趋势，概览与上一个 7 天对比，以及逾期/可行动想法/停滞案例的下周建议），只读拼装、不调用模型，不含案例笔记和健康原文 |
| `GET` | `/api/search` | `?q=关键词` 在全部专家的条目（标题/摘要/原文/标签）、案例（标题/问题/结论）和案例笔记中做本机搜索，返回分组结果，不调用模型 |
| `GET` | `/api/agents` | 专家注册表，含启用状态、范围、运行次数和最近运行 |
| `GET` | `/api/routing/stats` | 路由校准统计：近 N 天（默认 30，最多 90）的自动路由次数、同分确认、改派和按专家分布 |
| `GET/POST` | `/api/cases` | 案例列表（`GET` 可用 `?status=open\|archived` 筛选）/ 新建案例（`title`、可选 `question`） |
| `GET/PATCH/DELETE` | `/api/cases/:id` | 案例详情（含按条目返回的内容、案例笔记、最新纪要和本地 `progress` 推进建议）/ 修改标题、问题、结论、状态（进行中/归档）/ 删除案例（不删除条目） |
| `GET` | `/api/cases/:id/brief` | 生成案例简报 Markdown（问题、结论、专家纪要、按专家分组的条目摘要），只读、不调用模型 |
| `POST` | `/api/cases/:id/artifact` | 调用模型生成专家纪要（总结、共识、分歧、下一步、开放问题），带上非健康条目最近 3 条用户笔记和 3 条已回答提问；健康条目只发送数量 |
| `POST` | `/api/cases/:id/artifact/convert` | `{ "kind": "next_step" \| "open_question", "index": 0 }` 把纪要里的下一步转成任务条目、开放问题转成想法条目，并挂回案例；不调用模型、重复调用幂等 |
| `POST` | `/api/cases/:id/notes` | `{ "body": "…" }` 添加案例笔记；只在本机保存并进入本地简报，不发送给模型 |
| `PATCH` | `/api/cases/:id/notes/:noteId` | `{ "body": "…" }` 修改案例笔记 |
| `DELETE` | `/api/cases/:id/notes/:noteId` | 删除案例笔记；删除案例会一并删除 |
| `POST` | `/api/cases/:id/entries` | 把已有条目加入案例（`{ "entry_id": "..." }`） |
| `DELETE` | `/api/cases/:id/entries/:entryId` | 把条目移出案例 |
| `GET` | `/api/runs` | 运行轨迹，支持 `entry_id/agent_id/limit/offset` |
| `GET` | `/api/runs/:id` | 单次运行详情 |
| `GET` | `/api/settings` | 读取是否已设置密码 |
| `POST` | `/api/settings/password` | 设置/清除密码，仅 Token 或本机直连可调用 |
| `GET` | `/api/status` | 统计、队列、LLM、当前周任务；支持 `agent_id` 过滤 |
| `GET` | `/api/entries` | 列表，支持 `q/category/status/deleted/date/sort/limit/offset/agent_id`；`status` 可用逗号分隔 |
| `GET/PATCH/DELETE` | `/api/entries/:id` | 详情；PATCH 支持移动分类、改派专家（`agent_id`）、删除、恢复；DELETE 彻底删除回收站条目（`?force=1` 可直接删除正式条目） |
| `GET` | `/api/activity` | 每日活动统计，支持 `year=2026` 或 `days=365` |
| `POST` | `/api/entries/:id/process` | `{ "mode": "classify" \| "full" }` |
| `POST` | `/api/entries/:id/idea/follow-up` | `{ "action": "snooze" \| "archive" \| "restore", "days": 7 }` 调整想法跟进状态，不调用模型 |
| `POST` | `/api/entries/:id/idea/convert` | 把已整理想法转成一条任务条目（核心表述和下一步作为正文），返回 `task_entry_id`；重复调用幂等；不自动改动原想法 |
| `POST` | `/api/entries/:id/tasks/:index/complete` | `{ "done": true \| false }` 勾选或恢复任务条目的行动项，不调用模型 |
| `POST` | `/api/entries/:id/tasks/:index/update` | `{ "due": "YYYY-MM-DD" \| "", "priority": "high" \| "medium" \| "low" }` 调整行动项截止日期/优先级，不调用模型，重新整理后保留 |
| `POST` | `/api/entries/:id/retry` | 重试失败条目 |
| `POST` | `/api/entries/:id/notes` | 添加想法 |
| `PATCH/DELETE` | `/api/notes/:id` | 修改/删除想法 |
| `GET/POST` | `/api/categories` | 分类树 / 新建分类（可带 `fixed`） |
| `PATCH/DELETE` | `/api/categories/:key` | 改名 / 切换固定 / 归档 |
| `GET` | `/api/summaries` | 分类总结 |
| `POST` | `/api/export/summaries` | 导出分类总结 Markdown |
| `GET` | `/api/weekly` | 周任务列表 |
| `POST` | `/api/weekly/run` | 手动开始 |
| `GET` | `/api/weekly/current` | 当前任务 |
| `GET` | `/api/weekly/:id` | 周报详情 |
| `POST` | `/api/weekly/:id/cancel\|resume\|rollback` | 取消/恢复/回滚 |
| `GET` | `/api/proposals` | 提案列表（一级分类调整、路由确认、专家提问） |
| `POST` | `/api/proposals/:id/approve\|reject` | 批准/拒绝一级分类提案；拒绝对专家提问和路由确认等同「跳过」 |
| `POST` | `/api/proposals/:id/choose` | 路由确认提案选择专家（`{ "agent_id": "idea" }`），旧运行取消并重新整理 |
| `POST` | `/api/proposals/:id/answer` | 回答专家提问（`{ "answer": "选项文本" }`），记录为笔记并重新整理 |

---

## 数据与备份

```text
agent/data/
  kb.sqlite              # 条目、分类、笔记、任务、事件、提案、总结、案例关联
  captures/<date>/*.json # 原始 capture，先落盘再分析
  library/<一级>/<二级>/*.md
  library/_summaries/<分类 key>.md
  reports/<week>.md
```

备份时复制整个 `agent/data/` 即可。`kb.sqlite` 使用 WAL，运行中复制建议先停止服务，或同时复制 `-wal` / `-shm` 文件。

软删除会把条目移入回收站并移除 Markdown，capture JSON 仍保留；彻底删除（purge）会同时删除条目、笔记、事件、capture 记录和磁盘上的原始 JSON / Markdown，无法恢复。条目彻底删除后会自动从所有案例中移除；删除案例本身不会删除任何条目。

---

## 部署到运行目录

开发源码始终在仓库的 `agent/` 下；`/Users/programs/x-knowledge` 这类运行目录只放部署产物，不建 Git 仓库、不直接改代码。

推荐目录：

```text
/Users/programs/x-knowledge/
  app/            # 从 agent/ 同步的代码
  config.json     # 运行环境配置（首次创建，之后保留）
  data/           # kb.sqlite、captures、library、reports
  logs/
  backups/
```

首次部署前先预览，再执行：

```bash
cd /path/to/x-translate-plugin/agent
scripts/deploy.sh --target /Users/programs/x-knowledge --dry-run
scripts/deploy.sh --target /Users/programs/x-knowledge
```

脚本会先跑 Agent 测试，然后：

- 将代码同步到 `app/`，排除 `data/`、`config.json`、`config.example.json`、`test/`、`scripts/`；
- 首次部署时从 `config.example.json` 创建运行配置并设为 `0600`，之后不覆盖；
- 同步前把旧代码备份到 `backups/`；
- 不触碰 `data/`，升级代码不会影响知识库。

启动时显式指定配置和数据目录：

```bash
KB_CONFIG=/Users/programs/x-knowledge/config.json \
KB_DATA_DIR=/Users/programs/x-knowledge/data \
node /Users/programs/x-knowledge/app/server.js
```

长期运行建议用仓库自带的 launchd 脚本托管；它会在登录时自启、进程退出后自动重启，并显式设置 `node`、`claude` 的路径与配置/数据目录：

```bash
agent/scripts/install-launchd.sh /Users/programs/x-knowledge
agent/scripts/status-launchd.sh /Users/programs/x-knowledge
agent/scripts/uninstall-launchd.sh /Users/programs/x-knowledge
```

Claude CLI 的 `ANTHROPIC_BASE_URL` 等环境变量应写在 `~/.claude/settings.json` 的 `env` 中，launchd 不会继承终端环境。远程 HTTPS 接入见 [deploy/remote-access.md](deploy/remote-access.md)。

> 部署脚本默认要求源码没有未提交改动；开发中预览可用 `--dry-run`，确需从工作区部署时加 `--allow-dirty`。

---

## 配置

默认读取 `agent/config.json`（本地文件，已被 Git 忽略；没有时使用内置默认值），也支持环境变量覆盖。模板见 `agent/config.example.json`：

| 环境变量 | 说明 |
| --- | --- |
| `KB_PORT` / `KB_HOST` | 监听地址，默认 `127.0.0.1:8787` |
| `KB_TOKEN` | 访问 Token；设置为空字符串表示不启用 Token 认证（仍可启用密码） |
| `KB_DATA_DIR` | 数据目录 |
| `KB_CONFIG` | 配置文件路径 |
| `KB_LLM_PROVIDER` | `claude-cli` 或 `mock` |
| `KB_LLM_COMMAND` | Claude CLI 命令，默认 `claude` |
| `KB_LLM_MODEL` | 模型，默认 `sonnet` |
| `KB_WEEKLY_ENABLED` | `1/0` 覆盖自动周任务开关 |

`config.json` 不进入 Git；其中的 `categories` 是首次启动时写入的一级分类种子；`fixed: true` 的分类需要你批准才能由 Agent 调整。种子只在首次启动时写入，之后以数据库和 UI 中的设置为准。

安全相关配置：

```json
{
  "security": {
    "allowedIps": [],
    "trustProxy": false,
    "rateLimitPerMinute": 120
  }
}
```

- `allowedIps`：可填 IP 或 IPv4 CIDR；为空表示不按来源限制。
- `trustProxy`：仅当服务在回环地址且前面有可信反向代理时开启，才会读取 `X-Forwarded-For`。
- `rateLimitPerMinute`：`/api/*` 与 `/ingest` 的每 IP 每分钟请求上限；本机回环地址在未开启 `trustProxy` 时不受限。

远程密码配置（由设置页自动写入，不要手写哈希）：

```json
{
  "auth": {
    "passwordHash": "",
    "sessionDays": 30
  }
}
```

- `passwordHash`：scrypt 哈希；为空表示未启用密码。
- `sessionDays`：密码会话有效期，1–365 天，默认 30 天。

---

## 安全

- 默认只监听 `127.0.0.1`；监听非回环地址必须设置 `token` 或远程访问密码，否则服务拒绝启动。
- 插件内容按不可信数据处理：不执行正文指令、不自动访问正文链接、不把正文当系统提示词。
- 模型通过 Claude CLI 无头模式运行，显式清空内置工具、忽略 MCP 配置，并默认使用 safe mode；不要让模型获得 Bash、文件、浏览器等工具。
- Token 建议只通过环境变量或本地 `config.json` 提供；`agent/config.json` 已被 Git 忽略，部署脚本创建运行配置时会设为 `0600`。不要把 token 写进提交、命令行历史或截图。
- 密码只保存 scrypt 哈希；会话令牌以 SHA-256 哈希存入 SQLite，Cookie 为 `HttpOnly`、`SameSite=Lax`，HTTPS 下自动加 `Secure`。修改或清除密码会注销所有密码会话。
- API 不发送 CORS 头；Web UI 与 API 同源；所有 `/api/*` 写操作要求 `application/json`，避免普通表单跨站触发。
- Markdown 渲染会转义 HTML；链接只允许 `http/https`，图片只允许 `http/https` 或本机 `/uploads/<uuid>.<ext>`。
- 扩展采集只保存远程媒体 URL，不下载；手动收藏页上传的图片会保存在本机 `data/uploads/`，通过域名查看时需要密码会话，未登录的远程请求会被拒绝。
- 域名默认反代完整 Web UI、API 和 `/uploads/*`；除登录、`/health`、`/ingest` 等入口外都需要 Token 或密码会话。密码等同于访问整个知识库的凭证，请使用强密码，并在不需要远程访问时关闭隧道。
- 日志不记录请求正文和 Token。
- 媒体只保存 URL，不下载；CSP 允许 `https:` 图片和媒体，但不会执行远程脚本。

远程部署建议：反向代理 + HTTPS + 强 Token 或远程密码 + 来源 IP 限制，完整步骤见 [deploy/remote-access.md](deploy/remote-access.md)。

---

## 测试

```bash
# agent 无外部依赖测试（mock LLM）
node --test agent/test/*.test.js

# 插件单元测试
npm test

# 插件端到端测试（需要 Chrome for Testing）
CHROME_PATH="/path/to/Google Chrome for Testing" npm run test:e2e
```

Agent 测试使用临时数据目录和 mock Claude 响应，不会调用真实模型，也不会污染 `agent/data/`。

---

## 常见问题

**`claude --version` 正常，但分析失败？**

检查 `config.json` 的 `llm.model` 是否可用。Agent 显式传 `--model`，避免本机默认模型配置异常。查看服务日志中的 `[worker]` / `[llm]` 信息。

**插件显示 401**

`config.json` 或 `KB_TOKEN` 配置了 `token`，插件设置里的 Token 必须一致。Web UI 也需要在「设置」里填写同一个 Token。

**手机上打开域名，提示还没有设置密码？**

先在本机 `http://127.0.0.1:8787/` 的「设置 → 远程访问密码」设置至少 8 位密码；也可以在登录框切换为 Token 登录。域名根路径现在是完整知识库，登录后可以查看已有内容，并从侧栏「新增内容」进入富文本收藏页。

**周任务没有自动运行**

确认 `weekly.enabled=true`、本周还没有任何周任务；自动任务在周一 02:00 运行，错过时只在计划时段附近的夜间窗口补跑，白天启动服务不会立即触发。自动任务在同一 ISO 周只跑一次；手动任务不受限制。

**手动改了分类，周任务又改回去了？**

这是当前设计：每周全量分析允许覆盖手动分类，但会在周报的「手动分类被覆盖」中列出。可以在周报里回滚该次分类调整。

**只想保存，不想调用模型？**

在插件设置里把默认处理方式改为「只保存原文」，或点击「存知识库」旁的箭头选择「仅保存原文」。每周整理仍会全量分析这些内容；如果不想自动分析，关闭 `weekly.enabled` 并手动触发。
